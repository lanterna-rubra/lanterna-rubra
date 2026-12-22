/**
 * AX2: one installation, a connection at GitHub and a connection at Azure DevOps, both
 * stand-ins. A night reads and evaluates both; a fix is a pull request in each; what people
 * did with the pull requests is found in each; and a limit of one provider holds back that
 * connection alone.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { type AzureDevOpsCredential, personalAccessToken } from "@lanterna-rubra/provider-azure-devops";
import { FakeAzureDevOps, selfSignedCertificate } from "@lanterna-rubra/provider-azure-devops/fake";
import { FakeGitHub } from "@lanterna-rubra/provider-github/fake";
import { hasOpenRun } from "@lanterna-rubra/store";

import { readFooter } from "../src/remediation/fixes.ts";
import { issueToken, Pacer } from "../src/run/broker.ts";
import { type TestInstallation, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";
import { azureDevOpsCredential, azureDevOpsKit, githubKit, kitsByProvider, rateLimitReporter } from "../src/wiring.ts";
import { createApp } from "./app.ts";
import { appKeys, until } from "./support.ts";
import { type Json, license, TOKEN } from "./world.ts";

const keys = appKeys();
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const item of cleanup.splice(0).reverse()) await item();
});

const CONFIG = `apiVersion: lanterna-rubra/v1
kind: Config
connections:
  - id: gh
    provider: github
    organization: acme
    mode: read-write
  - id: ado
    provider: azure-devops
    organization: contoso
    project: Payments Platform
    mode: read-write
`;

const READ = "read-token";
const WRITE = "write-token";
const NO_WRITE_TOKEN = "The remediator was given no token that writes to Azure DevOps (LR_AZURE_DEVOPS_WRITE_TOKEN).";

async function both(
  options: {
    azure?: ConstructorParameters<typeof FakeAzureDevOps>[0];
    /** The token the remediator holds for Azure DevOps. None: the one that reads, and it is told so. */
    writeToken?: string | null;
    repositories?: number;
    workers?: number;
    pacer?: Pacer;
    requestsPerMinute?: number;
    /** The control repo's file, in place of the one above. */
    config?: string;
    /** What the scheduler and the remediator ask Azure DevOps with, in place of the two tokens. */
    credentials?(azure: FakeAzureDevOps): { read: AzureDevOpsCredential; write: AzureDevOpsCredential };
  } = {},
) {
  const github = new FakeGitHub({ owner: "acme", appPublicKey: keys.publicKey });
  github.installationPermissions = { ...github.installationPermissions, contents: "write", pull_requests: "write" };
  github.addRepository({ name: "api", files: { "README.md": "# api\n" } });
  github.addRepository({ name: "web", files: { "README.md": "# web\n" } });
  github.addRepository({ name: "docs", files: { "README.md": "# docs\n", LICENSE: "MIT\n" } });
  github.start();
  cleanup.push(() => github.stop());

  const azure = new FakeAzureDevOps({
    organization: "contoso",
    project: "Payments Platform",
    tokens: { [READ]: { name: "engine" }, [WRITE]: { name: "engine", write: true } },
    ...options.azure,
  });
  azure.addRepository({
    name: "Billing API",
    files: { "README.md": "# billing\n", "bin/run.sh": "#!/bin/sh\n" },
    executable: ["bin/run.sh"],
  });
  azure.addRepository({ name: "ledger", files: { "README.md": "# ledger\n" } });
  azure.addRepository({ name: "docs", files: { "README.md": "# docs\n", LICENSE: "MIT\n" } });
  for (let index = 0; index < (options.repositories ?? 0); index++)
    azure.addRepository({ name: `svc-${index}`, files: { "README.md": `# ${index}\n` } });
  azure.start();
  cleanup.push(() => azure.stop());

  const control = await writeControlRepo({
    "lanterna-rubra.yml": options.config ?? CONFIG,
    "recipes/has-license.yml": license(),
    "templates/license.hbs": "Copyright (c) the owners of {{repo.name}}\n",
  });
  cleanup.push(() => rm(control, { recursive: true, force: true }));

  const credentials = { kind: "app" as const, appId: "7", privateKey: keys.privateKey };
  const asked = options.credentials?.(azure) ?? {
    read: personalAccessToken(READ),
    write: personalAccessToken(options.writeToken ?? WRITE),
  };
  const budget = options.requestsPerMinute === undefined ? {} : { requestsPerMinute: options.requestsPerMinute };
  let kit: ReturnType<typeof kitsByProvider> | undefined;
  const installation: TestInstallation = await testInstallation({
    control,
    kit: (db) => {
      kit = kitsByProvider({
        github: githubKit({ credentials, apiUrl: github.url, onRateLimit: rateLimitReporter(db) }),
        "azure-devops": azureDevOpsKit({
          credential: asked.read,
          baseUrl: azure.url,
          onRateLimit: rateLimitReporter(db),
          ...budget,
        }),
      });
      return kit;
    },
    // What the remediator holds, and nothing else is handed.
    writeKit: () =>
      kitsByProvider({
        github: githubKit({ credentials, apiUrl: github.url }),
        "azure-devops":
          options.writeToken === null
            ? azureDevOpsKit({ credential: asked.read, baseUrl: azure.url, readOnly: NO_WRITE_TOKEN })
            : azureDevOpsKit({ credential: asked.write, baseUrl: azure.url }),
      }),
    broker: { tokenFor: (job) => issueToken(installation.db, kit as ReturnType<typeof kitsByProvider>, job, options.pacer) },
    ...(options.workers === undefined ? {} : { workers: options.workers }),
  });
  cleanup.push(() => installation.close());

  const app = createApp({ db: installation.db, log: installation.log, api: { tokens: [{ name: "omar", token: TOKEN }] } });
  const api = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const response = await app.request(`/api/v1${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${TOKEN}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    return { status: response.status, body: (await response.json()) as Json };
  };
  const settle = async () => {
    do await installation.scheduler.tick();
    while (await hasOpenRun(installation.db));
  };
  const idOf = async (connection: string, name: string) =>
    (
      await installation.db
        .selectFrom("repository")
        .select("id")
        .where("connection_id", "=", connection)
        .where("name", "=", name)
        .executeTakeFirstOrThrow()
    ).id;
  const night = async (kind: "incremental" | "full" = "incremental") => {
    const run = await installation.run(kind);
    expect(`${run.status} ${run.error ?? ""}`).toBe("completed ");
    return run as Json;
  };
  const propose = async (connection: string, name: string) =>
    api(`/repositories/${await idOf(connection, name)}/recipes/has-license/fix`, { method: "POST" });
  const fix = async (connection: string, name: string) => {
    const asked = await propose(connection, name);
    expect(`${asked.status} ${asked.body.error?.message ?? ""}`).toBe("202 ");
    await settle();
    return (await api(`/fixes/${asked.body.id}`)).body;
  };
  const connections = async () => (await api("/remediation")).body.connections as Json[];
  return { github, azure, installation, api, night, propose, fix, idOf, connections, control };
}

describe("an installation with a connection at each provider", () => {
  test("a night reads, evaluates and scores both; a fix is a pull request in each; a merge and a refusal are found in each", async () => {
    const w = await both();
    const first = await w.night("full");
    expect(first.health.repositories).toMatchObject({ planned: 6, evaluated: 6, failed: 0 });
    expect(first.health.errors).toEqual({});

    // Both inventories, each under its connection, with the names its provider gives.
    const listed = (await w.api("/repositories?limit=100")).body.items as Json[];
    expect(listed.map((item) => `${item.connectionId} ${item.fullName}`).sort()).toEqual([
      "ado Payments Platform/Billing API",
      "ado Payments Platform/docs",
      "ado Payments Platform/ledger",
      "gh acme/api",
      "gh acme/docs",
      "gh acme/web",
    ]);
    const byProject = (await w.api(`/repositories?attribute=${encodeURIComponent("project:Payments Platform")}`)).body.items as Json[];
    expect(byProject.map((item) => item.name).sort()).toEqual(["Billing API", "docs", "ledger"]);
    const byProvider = (await w.api("/repositories?attribute=provider:azure-devops")).body.items as Json[];
    expect(byProvider).toHaveLength(3);
    // Evaluated and scored alike.
    for (const [connection, name, status] of [
      ["gh", "api", "fail"],
      ["gh", "docs", "pass"],
      ["ado", "Billing API", "fail"],
      ["ado", "docs", "pass"],
    ] as const) {
      const id = await w.idOf(connection, name);
      const results = (await w.api(`/repositories/${id}/results`)).body.items as Json[];
      expect(
        results.map((item) => [item.recipeId, item.status]),
        `${connection} ${name}`,
      ).toEqual([["has-license", status]]);
      expect((await w.api(`/repositories/${id}`)).body.score, `${connection} ${name}`).toMatchObject({
        score: status === "pass" ? 100 : 0,
      });
    }

    // Both may be written to: each was asked in its own way.
    await until(async () => (await w.connections()).every((connection) => connection.checkedAt !== null));
    expect((await w.connections()).map((connection) => [connection.id, connection.mode])).toEqual([
      ["ado", "read-write"],
      ["gh", "read-write"],
    ]);

    // A fix in each, twice: one that will be merged, one that will be refused.
    const fixes = {
      ghMerged: await w.fix("gh", "api"),
      ghRefused: await w.fix("gh", "web"),
      adoMerged: await w.fix("ado", "Billing API"),
      adoRefused: await w.fix("ado", "ledger"),
    };
    for (const [name, made] of Object.entries(fixes)) expect(made.state, name).toBe("open");
    expect(w.github.git.pulls("api")).toHaveLength(1);
    expect(w.github.git.pulls("web")).toHaveLength(1);

    const [billing] = w.azure.pulls("Billing API");
    const [ledger] = w.azure.pulls("ledger");
    expect(w.azure.pulls("Billing API")).toHaveLength(1);
    expect(billing).toMatchObject({
      title: "[lanterna-rubra] Add a LICENSE",
      branch: "lanterna-rubra/has-license",
      base: "main",
      status: "active",
      createdBy: "engine",
    });
    expect(fixes.adoMerged.pullRequest).toMatchObject({ number: billing?.number });
    expect(fixes.adoMerged.pullRequest.url).toEndWith(`/contoso/Payments%20Platform/_git/Billing%20API/pullrequest/${billing?.number}`);
    expect(w.azure.diffOf(billing?.number as number)).toEqual({ LICENSE: "Copyright (c) the owners of Billing API\n" });
    // What was executable still is, and the engine's own footer is in the text, which fits.
    expect(w.azure.executablesAt("Billing API", w.azure.branches("Billing API")["lanterna-rubra/has-license"] as string)).toEqual([
      "bin/run.sh",
    ]);
    expect((billing?.description as string).length).toBeLessThanOrEqual(4000);
    expect(readFooter(billing?.description as string)).toMatchObject({ recipe: "has-license", attempt: fixes.adoMerged.id });
    // Labels are not a list a repository keeps there: every one a fix asks for is put on.
    expect(billing?.labels).toContain("lanterna-rubra");
    // One push and one pull request for each, a label or more, and nothing else.
    const counts = w.azure.writeCounts();
    expect({ push: counts.push, opened: counts["pull.open"] }).toEqual({ push: 2, opened: 2 });
    expect(Object.keys(counts).sort()).toEqual(["pull.label", "pull.open", "push"]);

    // A quiet night: all four are read, and left alone.
    const mark = w.azure.writes.length;
    const quiet = await w.night();
    expect(quiet.health.remediation.reconciled).toMatchObject({ checked: 4, merged: 0, declined: 0, obsolete: 0 });
    expect(w.azure.writes.length).toBe(mark);

    // People act, at each provider.
    w.github.git.merge("api", 1, "alice");
    w.github.git.close("web", 1, "alice");
    w.azure.merge("Billing API", billing?.number as number, "alice");
    w.azure.close("ledger", ledger?.number as number, "bob");
    const after = await w.night();
    expect(after.health.remediation).toMatchObject({ reconciled: { merged: 2, declined: 2 }, settled: { fixed: 2, withoutEffect: 0 } });
    const read = async (made: Json) => (await w.api(`/fixes/${made.id}`)).body;
    expect(await read(fixes.ghMerged)).toMatchObject({ state: "merged", effect: "fixed" });
    expect(await read(fixes.adoMerged)).toMatchObject({ state: "merged", effect: "fixed" });
    expect((await read(fixes.ghRefused)).state).toBe("declined");
    const refused = await read(fixes.adoRefused);
    expect(refused.state).toBe("declined");
    expect(refused.reason).toMatch(/^Declined; nothing is proposed by itself before \d{4}-\d\d-\d\d\.$/);
    // The branch of the refused one was the engine's and nobody else's: taken away, at each.
    expect(w.github.git.branches("web")).toEqual({});
    expect(Object.keys(w.azure.branches("ledger"))).toEqual(["main"]);
    expect((await w.propose("ado", "ledger")).body.error?.code).toBe("declined");
    // The repository that was fixed passes, and scores so.
    expect((await w.api(`/repositories/${await w.idOf("ado", "Billing API")}`)).body.score).toMatchObject({ score: 100 });
  }, 180_000);

  test("a branch deleted at Azure DevOps leaves its pull request open there: the engine closes it, and takes it as the refusal it is", async () => {
    const w = await both();
    await w.night("full");
    await until(async () => (await w.connections()).every((connection) => connection.checkedAt !== null));
    const made = await w.fix("ado", "ledger");
    const [ledger] = w.azure.pulls("ledger");
    w.azure.removeBranch("ledger", "lanterna-rubra/has-license", "bob");
    expect(ledger?.status).toBe("active");
    const mark = w.azure.writes.length;
    const after = await w.night();
    expect(after.health.remediation.reconciled).toMatchObject({ checked: 1, declined: 1, obsolete: 0, abandoned: 0 });
    const read = (await w.api(`/fixes/${made.id}`)).body;
    expect(read.state).toBe("declined");
    expect(read.reason).toMatch(/^Declined; nothing is proposed by itself before \d{4}-\d\d-\d\d\.$/);
    // Said in the pull request, which is closed; and no branch is made again for it.
    expect(w.azure.pulls("ledger")[0]).toMatchObject({ status: "abandoned" });
    expect(w.azure.pulls("ledger")[0]?.threads.some((thread) => thread.content?.includes("was deleted"))).toBe(true);
    expect(w.azure.writes.slice(mark).map((write) => write.kind)).toEqual(["pull.comment", "pull.close"]);
    expect(Object.keys(w.azure.branches("ledger"))).toEqual(["main"]);
    expect((await w.propose("ado", "ledger")).body.error?.code).toBe("declined");
    // A night later there is nothing left to do.
    const later = w.azure.writes.length;
    await w.night();
    expect(w.azure.writes.length).toBe(later);
  }, 120_000);

  test("with service principals in place of the two tokens: the night is read as one, a fix is written as the other, and each asked for one token", async () => {
    const tenantId = "11111111-2222-3333-4444-555555555555";
    const pair = selfSignedCertificate();
    const w = await both({
      azure: {
        // No personal access token is known to the service: whatever is read or written is a principal's doing.
        tokens: {},
        principals: {
          reader: { name: "engine", tenantId, secret: "the-secret-of-the-reader" },
          writer: { name: "engine", tenantId, certificate: pair.certificate, write: true },
        },
      },
      credentials: (azure) => ({
        read: azureDevOpsCredential(
          { kind: "principal", tenantId, clientId: "reader", clientSecret: "the-secret-of-the-reader" },
          { loginUrl: azure.loginUrl },
        ),
        write: azureDevOpsCredential(
          { kind: "principal", tenantId, clientId: "writer", certificate: pair.withKey },
          { loginUrl: azure.loginUrl },
        ),
      }),
    });
    const first = await w.night("full");
    expect(first.health.repositories).toMatchObject({ planned: 6, evaluated: 6, failed: 0 });
    expect(first.health.errors).toEqual({});
    // The workers fetched three repositories with what they were handed: the reader's one token.
    expect(w.azure.issued.filter((item) => item.clientId === "reader")).toHaveLength(1);

    await until(async () => (await w.connections()).every((connection) => connection.checkedAt !== null));
    expect((await w.connections())[0]).toMatchObject({ id: "ado", mode: "read-write" });
    const fixed = await w.fix("ado", "ledger");
    expect(fixed.state).toBe("open");
    expect(w.azure.pulls("ledger")).toHaveLength(1);
    expect(w.azure.writes.every((write) => write.by === "engine")).toBe(true);
    expect(w.azure.issued.map((item) => item.clientId).sort()).toEqual(["reader", "writer"]);
  }, 120_000);

  test("without a token that writes, the Azure DevOps connection is read-only and says which variable is missing; GitHub's is not touched by it", async () => {
    const w = await both({ writeToken: null });
    await w.night("full");
    await until(async () => (await w.connections()).every((connection) => connection.checkedAt !== null));
    const [ado, gh] = await w.connections();
    expect(ado).toMatchObject({
      id: "ado",
      provider: "azure-devops",
      declared: "read-write",
      mode: "read-only",
      code: "not_granted",
      reason: NO_WRITE_TOKEN,
      missing: [],
    });
    expect(gh).toMatchObject({ id: "gh", provider: "github", mode: "read-write" });
    const refused = await w.propose("ado", "ledger");
    expect(refused.status).toBe(409);
    expect(refused.body.error).toEqual({ code: "read_only", message: NO_WRITE_TOKEN });
    expect((await w.fix("gh", "api")).state).toBe("open");
    await w.night();
    expect(w.azure.writes).toEqual([]);
  }, 120_000);

  test("a token that only reads, given as the one that writes, is found out by asking — and names the scope it lacks", async () => {
    const w = await both({ writeToken: READ });
    await w.night("full");
    await until(async () => (await w.connections()).every((connection) => connection.checkedAt !== null));
    expect((await w.connections())[0]).toMatchObject({
      id: "ado",
      mode: "read-only",
      code: "not_granted",
      missing: ["Code: Read & write"],
    });
    expect(w.azure.writes).toEqual([]);
  }, 120_000);

  test("a limit reached at Azure DevOps holds that connection back and not the other, and the night completes", async () => {
    // What a window allows is less than the content of the project asks for.
    const w = await both({ azure: { rateLimit: { limit: 40, windowMs: 3_000 } }, repositories: 17, workers: 2 });
    const run = await w.night("full");
    expect(run.health.repositories).toMatchObject({ planned: 23, evaluated: 23, failed: 0 });
    expect(run.health.errors).toEqual({});
    expect(w.installation.logs.some((line) => String(line.message).startsWith("rate limit reached"))).toBe(true);
    const paused = Object.fromEntries(
      (await w.installation.db.selectFrom("connection").select(["id", "paused_until", "rate_limits"]).execute()).map((row) => [
        row.id,
        row,
      ]),
    );
    expect(paused.ado?.paused_until).not.toBeNull();
    expect(paused.gh?.paused_until).toBeNull();
    expect(paused.ado?.rate_limits.tstu).toMatchObject({ limit: 40 });
    // Each provider's requests are counted under its own connection, by its own kinds.
    // A download there is three requests, and no token is asked for: counted as what it is.
    expect(run.health.apiCalls.ado).toMatchObject({ "content.commit": 20, "content.tree": 20, "content.archive": 20 });
    expect(run.health.apiCalls.ado?.token).toBeUndefined();
    expect(run.health.apiCalls.gh).toMatchObject({ token: 3, "content.archive": 3 });
    expect(run.health.apiCalls.gh?.["content.archive"]).toBe(3);
  }, 180_000);

  test("the pace of content is each provider's own: Azure DevOps' in requests, and GitHub's is not spent by it", async () => {
    let now = 1_000_000;
    const asked: Array<{ connection: string; points: number; perMinute: number | undefined; early: boolean }> = [];
    class Watched extends Pacer {
      override take(connection: string, points: number, perMinute?: number): Date | undefined {
        const wait = super.take(connection, points, perMinute);
        asked.push({ connection, points, perMinute, early: wait !== undefined });
        // The pacer's clock stands still, and a minute passes whenever somebody was told to wait:
        // nothing here depends on how fast the test runs.
        if (wait !== undefined) now += 60_000;
        return wait;
      }
    }
    const pacer = new Watched(700, () => now);
    // Three requests for the content of a commit; six a minute lets one repository through at a time.
    const w = await both({ pacer, requestsPerMinute: 6 });
    const run = await w.night("full");
    expect(run.health.repositories).toMatchObject({ planned: 6, evaluated: 6, failed: 0 });
    const of = (connection: string) => asked.filter((item) => item.connection === connection);
    // Azure DevOps: three requests against its own six a minute, and the third repository waits.
    expect(new Set(of("ado").map((item) => `${item.points}/${item.perMinute}`))).toEqual(new Set(["3/6"]));
    expect(of("ado").some((item) => item.early)).toBe(true);
    expect(of("ado").filter((item) => !item.early)).toHaveLength(3);
    // GitHub: its points against the installation's budget, of which nothing was taken by the other.
    expect(new Set(of("gh").map((item) => `${item.points}/${item.perMinute}`))).toEqual(new Set(["6/undefined"]));
    expect(of("gh").some((item) => item.early)).toBe(false);
  }, 180_000);

  test("a connection's own pace, written in the control repo, comes before its provider's, and follows the file from run to run", async () => {
    let now = 1_000_000;
    let asked: Array<{ connection: string; points: number; perMinute: number | undefined; early: boolean }> = [];
    class Watched extends Pacer {
      override take(connection: string, points: number, perMinute?: number): Date | undefined {
        const wait = super.take(connection, points, perMinute);
        asked.push({ connection, points, perMinute, early: wait !== undefined });
        // As above: the clock stands still, and a minute passes when somebody was told to wait.
        if (wait !== undefined) now += 60_000;
        return wait;
      }
    }
    const paces = (item: string) =>
      new Set(asked.filter((entry) => entry.connection === item).map((entry) => `${entry.points}/${entry.perMinute}`));
    const paced = CONFIG.replace("    organization: acme\n", "    organization: acme\n    pacePerMinute: 12\n").replace(
      "    project: Payments Platform\n",
      "    project: Payments Platform\n    pacePerMinute: 0\n",
    );
    expect(paced).not.toBe(CONFIG);
    // The process was started with six requests a minute for Azure DevOps; the file says none there, and twelve points at GitHub.
    const w = await both({ pacer: new Watched(700, () => now), requestsPerMinute: 6, config: paced });
    const run = await w.night("full");
    expect(run.health.repositories).toMatchObject({ planned: 6, evaluated: 6, failed: 0 });
    // GitHub: six points for a repository against twelve a minute, so one waits for another.
    expect(paces("gh")).toEqual(new Set(["6/12"]));
    expect(asked.some((entry) => entry.connection === "gh" && entry.early)).toBe(true);
    // Azure DevOps: no pacing at all, whatever the process was given.
    expect(paces("ado")).toEqual(new Set(["3/0"]));
    expect(asked.some((entry) => entry.connection === "ado" && entry.early)).toBe(false);

    // The fields are taken out: from the run that picks the file up, each provider's own number again. Nothing was restarted.
    await updateControlRepo(w.control, { "lanterna-rubra.yml": CONFIG });
    asked = [];
    const next = await w.night("full");
    expect(next.health.repositories).toMatchObject({ planned: 6, evaluated: 6, failed: 0 });
    expect(paces("gh")).toEqual(new Set(["6/undefined"]));
    expect(paces("ado")).toEqual(new Set(["3/6"]));
  }, 180_000);
});
