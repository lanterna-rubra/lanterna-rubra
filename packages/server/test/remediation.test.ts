import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { changeSetDiff, changeSetHash, describeChanges } from "@lanterna-rubra/core";
import { FakeGitHub } from "@lanterna-rubra/provider-github/fake";
import { hasOpenRun } from "@lanterna-rubra/store";

import { createApp } from "../src/api/app.ts";
import { issueToken } from "../src/broker.ts";
import { commitHash, readFooter } from "../src/fixes.ts";
import type { RemediatorOptions } from "../src/remediator.ts";
import { type TestInstallation, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";
import { githubKit, rateLimitReporter } from "../src/wiring.ts";
import { appKeys, until } from "./support.ts";

// Responses are checked by the assertions, not by the compiler.
type Json = any;

const TOKEN = "omar-token-0123456789abcdef";
const keys = appKeys();

const config = (options: { mode?: "read-write"; allowWorkflows?: boolean; remediation?: string } = {}) =>
  `apiVersion: lanterna-rubra/v1
kind: Config
connections:
  - id: main
    provider: github
    organization: acme
${options.mode ? `    mode: ${options.mode}\n` : ""}${options.allowWorkflows ? "    allowWorkflows: true\n" : ""}catalog:
  standard: false
${options.remediation ? `remediation:\n${options.remediation}` : ""}`;

const license = (version = "1.0.0") => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: has-license
  version: ${version}
  title: Repository has a license
  description: Every repository says under which terms it may be used. Ask @legal, see #12.
  severity: high
  category: licensing
  docsUrl: https://example.com/standards/license
spec:
  check:
    fileExists: LICENSE
  failureMessage: No LICENSE found.
  fix:
    title: Add a LICENSE
    body: Adds the organization's license text.
    createFile:
      path: LICENSE
      template: license.hbs
`;

const ignoresEnv = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ignores-env
  version: 1.0.0
  title: Local environment files are ignored
  description: A .env file never belongs in version control.
  severity: medium
spec:
  check:
    fileMatches:
      path: .gitignore
      pattern: '^\\.env$'
  fix:
    title: Ignore .env
    body: Adds .env to .gitignore.
    appendLine:
      file: .gitignore
      line: .env
`;

/** A code recipe that fails until the file `FIXED-<id>` exists, with a fix of the caller's making. */
const code = (id: string, fix: string) => `export default {
  id: "${id}", version: "1.0.0", title: "${id}", description: "A recipe whose fix misbehaves.", severity: "low", inputs: ["content"],
  async check(ctx) {
    return (await ctx.files.exists("FIXED-${id}")) ? { status: "pass" } : { status: "fail", message: "Not fixed yet" };
  },
  async fix(ctx) {
${fix}
  },
};
`;
const described = `return { title: "A fix", body: "What it does." };`;

interface World {
  fake: FakeGitHub;
  control: string;
  installation: TestInstallation;
  api(path: string, init?: { method?: string; body?: unknown }): Promise<{ status: number; body: Json }>;
  /** Drive the scheduler until no run is waiting or in progress. */
  settle(): Promise<void>;
  /** A whole run of the given kind. */
  night(kind?: "incremental" | "full"): Promise<Json>;
  repositoryId(name: string): Promise<number>;
  propose(repository: string, recipe: string, body?: Record<string, unknown>): Promise<{ status: number; body: Json }>;
  /** Propose, let it run its course, and return the fix as the API shows it. */
  fix(repository: string, recipe: string, body?: Record<string, unknown>): Promise<Json>;
  read(id: number): Promise<Json>;
  /** Requests that changed something, by kind, since the world began or since `mark`. */
  writes(since?: number): Record<string, number>;
  /** The command line, talking to this installation's API over HTTP while the scheduler is driven. */
  lr(args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

const worlds: World[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const LR = join(import.meta.dir, "../../cli/src/bin.ts");
afterEach(async () => {
  for (const world of worlds.splice(0)) {
    for (const server of servers.splice(0)) await server.stop(true);
    await world.installation.close();
    await world.fake.stop();
    await rm(world.control, { recursive: true, force: true });
  }
});

async function world(
  options: {
    config?: string;
    files?: Record<string, string>;
    granted?: boolean;
    remediator?: RemediatorOptions | false;
    repositories?: Array<{ name: string; files: Record<string, string>; executable?: string[]; archived?: boolean }>;
  } = {},
): Promise<World> {
  const fake = new FakeGitHub({ owner: "acme", appPublicKey: keys.publicKey });
  if (options.granted !== false)
    fake.installationPermissions = { ...fake.installationPermissions, contents: "write", pull_requests: "write" };
  for (const repository of options.repositories ?? [
    {
      name: "api",
      files: { "README.md": "# api\n", ".gitignore": "node_modules\n", "scripts/run.sh": "#!/bin/sh\n" },
      executable: ["scripts/run.sh"],
    },
    { name: "web", files: { "README.md": "# web\n", ".gitignore": "dist\n" } },
    { name: "docs", files: { "README.md": "# docs\n", LICENSE: "MIT\n", ".gitignore": ".env\n" } },
  ])
    fake.addRepository(repository);
  fake.start();
  const control = await writeControlRepo({
    "lanterna-rubra.yml": options.config ?? config({ mode: "read-write" }),
    "recipes/has-license.yml": license(),
    "recipes/ignores-env.yml": ignoresEnv,
    "templates/license.hbs": "Copyright (c) the owners of {{repo.name}}\n",
    ...options.files,
  });
  const credentials = { kind: "app" as const, appId: "7", privateKey: keys.privateKey };
  let kit: ReturnType<typeof githubKit> | undefined;
  const installation: TestInstallation = await testInstallation({
    control,
    kit: (db) => {
      kit = githubKit({ credentials, apiUrl: fake.url, onRateLimit: rateLimitReporter(db) });
      return kit;
    },
    // Its own kit, as in a deployment: what the remediator holds, nothing else is handed.
    writeKit: () => githubKit({ credentials, apiUrl: fake.url }),
    broker: { tokenFor: (job) => issueToken(installation.db, kit as ReturnType<typeof githubKit>, job) },
    ...(options.remediator === undefined ? {} : { remediator: options.remediator }),
  });
  const app = createApp({ db: installation.db, log: installation.log, api: { tokens: [{ name: "omar", token: TOKEN }] } });
  const api: World["api"] = async (path, init = {}) => {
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
  const repositoryId = async (name: string) =>
    (await installation.db.selectFrom("repository").select("id").where("name", "=", name).executeTakeFirstOrThrow()).id;
  const propose: World["propose"] = async (repository, recipe, body) =>
    api(`/repositories/${await repositoryId(repository)}/recipes/${recipe}/fix`, { method: "POST", ...(body ? { body } : {}) });
  const read = async (id: number) => (await api(`/fixes/${id}`)).body;
  const self: World = {
    fake,
    control,
    installation,
    api,
    settle,
    repositoryId,
    propose,
    read,
    async night(kind = "incremental") {
      const run = await installation.run(kind);
      expect(`${run.status} ${run.error ?? ""}`).toBe("completed ");
      return run;
    },
    async fix(repository, recipe, body) {
      const asked = await propose(repository, recipe, body);
      expect(`${asked.status} ${asked.body.error?.message ?? ""}`).toBe("202 ");
      await settle();
      return read(asked.body.id);
    },
    lr: async () => ({ code: -1, stdout: "", stderr: "" }),
    writes(since = 0) {
      const out: Record<string, number> = {};
      for (const write of fake.git.writes.slice(since)) if (write.status < 400) out[write.kind] = (out[write.kind] ?? 0) + 1;
      return out;
    },
  };
  let served: ReturnType<typeof Bun.serve> | undefined;
  self.lr = async (args) => {
    if (!served) {
      served = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
      servers.push(served);
    }
    const child = Bun.spawn([process.execPath, LR, ...args], {
      env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", LR_SERVER_URL: `http://127.0.0.1:${served.port}`, LR_API_TOKEN: TOKEN },
      stdout: "pipe",
      stderr: "pipe",
    });
    // A command that waits, waits for runs: somebody has to carry them out meanwhile.
    let exited = false;
    const driver = (async () => {
      while (!exited) {
        await installation.scheduler.tick();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })();
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    exited = true;
    await driver;
    await settle();
    return { code, stdout, stderr };
  };
  worlds.push(self);
  return self;
}

/** A world whose first night is over and whose remediator has found out what it may do. */
async function ready(options: Parameters<typeof world>[0] = {}): Promise<World> {
  const made = await world(options);
  await made.night("full");
  await until(async () => {
    const connection = (await made.api("/remediation")).body.connections[0];
    return connection.declared === "read-only" || connection.checkedAt !== null;
  });
  return made;
}

describe("W1: nothing is written unless asked", () => {
  test("an installation that says nothing about writing writes nothing, and says why", async () => {
    // The App could write. The control repo does not say it may.
    const w = await ready({ config: config() });
    await w.night();
    await w.night("full");
    expect(w.fake.git.writes).toEqual([]);

    const status = (await w.api("/remediation")).body;
    expect(status.connections).toEqual([
      {
        id: "main",
        declared: "read-only",
        mode: "read-only",
        code: "not_declared",
        reason: 'The connection is not declared read-write in lanterna-rubra.yml (mode: "read-write").',
        missing: [],
        workflows: false,
        checkedAt: null,
      },
    ]);
    const refused = await w.propose("api", "has-license");
    expect(refused.status).toBe(409);
    expect(refused.body.error).toEqual({ code: "read_only", message: status.connections[0].reason });
    const can = (await w.api(`/repositories/${await w.repositoryId("api")}/recipes/has-license/fix`)).body;
    expect(can).toMatchObject({ canPropose: false, canPreview: true, refusal: { code: "read_only" } });
    const run = await w.night();
    expect(run.health.remediation).toMatchObject({ mode: "read-only", reconciled: null, fixes: {} });

    // The change can still be shown: that needs nothing but reading.
    const shown = await w.fix("api", "has-license", { preview: true });
    expect(shown).toMatchObject({ state: "dry_run", previewOnly: true, pullRequest: null, branch: null });
    expect(shown.files).toEqual([{ path: "LICENSE", action: "create", mode: "100644" }]);
    expect((await w.api(`/fixes/${shown.id}/diff`)).body.diff).toContain("+Copyright (c) the owners of api");
    expect(w.fake.git.writes).toEqual([]);
  }, 120_000);

  test("declared read-write without the App's permissions is read-only, and names what is missing", async () => {
    const w = await ready({ granted: false });
    const connection = (await w.api("/remediation")).body.connections[0];
    expect(connection).toMatchObject({
      declared: "read-write",
      mode: "read-only",
      code: "not_granted",
      missing: ["contents: write", "pull_requests: write"],
    });
    expect((await w.propose("api", "has-license")).body.error).toMatchObject({ code: "read_only" });
    expect(w.installation.logs.some((line) => line.message === "the connection is declared read-write and cannot be written to")).toBe(
      true,
    );
    await w.night();
    expect(w.fake.git.writes).toEqual([]);

    // Granted later: found out without a restart.
    w.fake.installationPermissions = { ...w.fake.installationPermissions, contents: "write", pull_requests: "write" };
    await until(async () => (await w.api("/remediation")).body.connections[0].mode === "read-write");
    expect((await w.fix("api", "has-license")).state).toBe("open");
  }, 120_000);

  test("without a remediator nothing can be written, whatever is declared and granted", async () => {
    const w = await world({ remediator: false });
    await w.night("full");
    expect((await w.api("/remediation")).body).toMatchObject({ remediator: { leader: null }, connections: [{ mode: "read-only" }] });
    expect((await w.propose("api", "has-license")).body.error.code).toBe("read_only");
  }, 120_000);
});

describe("W2: from a failing recipe to a merged pull request", () => {
  test("propose, deliver, merge — and the finding is closed as fixed by that pull request", async () => {
    const w = await ready();
    w.fake.git.addLabel("api", "lanterna-rubra");
    const head = w.fake.headSha("api");
    const fix = await w.fix("api", "has-license");

    expect(fix).toMatchObject({
      state: "open",
      origin: "person",
      requestedBy: "omar",
      branch: "lanterna-rubra/has-license",
      baseSha: head,
      pullRequest: { number: 1 },
      stats: { files: 1, created: 1, modified: 0, deleted: 0 },
    });
    expect(fix.events.map((event: Json) => event.to)).toEqual(["requested", "generating", "verified", "delivering", "open"]);

    // One pull request, on one branch, whose one commit stands on the commit the fix was verified on.
    const [pull] = w.fake.git.pulls("api");
    expect(w.fake.git.pulls("api")).toHaveLength(1);
    expect(w.fake.git.branches("api")).toEqual({ "lanterna-rubra/has-license": pull?.headSha as string });
    const commit = w.fake.git.commitOf("api", pull?.headSha as string);
    expect(commit).toMatchObject({ parents: [head], author: "lanterna-rubra[bot]", verified: true });
    expect(commitHash(commit?.message as string)).toBe(fix.changeSetHash);
    expect(w.fake.git.diffOf("api", 1)).toEqual({ LICENSE: "Copyright (c) the owners of api\n" });
    // What was executable still is: a tree made from a base tree keeps the modes of what it does not touch.
    expect(w.fake.git.executablesAt("api", pull?.headSha as string)).toEqual(["scripts/run.sh"]);

    // The title, the body and the footer of SPEC §6.3.
    expect(pull).toMatchObject({ title: "[lanterna-rubra] Add a LICENSE", base: "main", createdBy: "lanterna-rubra[bot]" });
    const body = pull?.body as string;
    for (const part of [
      "## What is wrong",
      "No LICENSE found.",
      "## Why",
      "`has-license`",
      "Adds the organization's license text.",
      "- Adds `LICENSE`",
    ])
      expect(body).toContain(part);
    // A recipe's words cannot call anybody, nor close an issue.
    expect(body).not.toContain("@legal");
    expect(body).not.toMatch(/#12\b/);
    expect(readFooter(body)).toEqual({ recipe: "has-license", version: "1.0.0", changeSet: fix.changeSetHash, attempt: fix.id });
    // The label that exists is put on; the category's label does not exist and is not made.
    expect(pull?.labels).toEqual(["lanterna-rubra"]);
    expect(w.fake.git.labelsCreated("api")).toEqual([]);
    // Three requests for the commit, one for the pull request, one for the label.
    expect(w.writes()).toEqual({ tree: 1, commit: 1, ref: 1, pull: 1, label: 1 });

    // W11: the stored diff is the diff of exactly that change, as the shared code prints it.
    const changes = new Map([["LICENSE", "Copyright (c) the owners of api\n"]]);
    expect(fix.changeSetHash).toBe(changeSetHash(changes));
    expect((await w.api(`/fixes/${fix.id}/diff`)).body.diff).toBe(changeSetDiff(await describeChanges(changes, async () => null)));

    // A night on which nothing happened to it: read, and left alone.
    const mark = w.fake.git.writes.length;
    const quiet = await w.night();
    expect(quiet.health.remediation.reconciled).toMatchObject({ checked: 1, merged: 0, declined: 0, obsolete: 0 });
    expect(w.fake.git.writes.length).toBe(mark);

    // Somebody merges it. The next run finds the recipe passing, and knows why.
    w.fake.git.merge("api", 1, "alice");
    const after = await w.night();
    expect(after.health.remediation).toMatchObject({ reconciled: { merged: 1 }, settled: { fixed: 1, withoutEffect: 0 } });
    expect(await w.read(fix.id)).toMatchObject({ state: "merged", effect: "fixed" });
    const finding = await w.installation.db.selectFrom("finding").selectAll().where("id", "=", fix.findingId).executeTakeFirstOrThrow();
    expect(finding).toMatchObject({ close_reason: "fixed", fixed_by_attempt_id: fix.id });
    expect(finding.closed_at).not.toBeNull();
    expect(w.fake.git.writes.length).toBe(mark);
  }, 120_000);

  test("merged, and the recipe still fails: the finding stays open and a new fix may be proposed", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license");
    w.fake.git.merge("api", 1);
    // ... and somebody takes the file away again before the night.
    w.fake.push("api", { LICENSE: null });
    await w.night();
    expect(await w.read(fix.id)).toMatchObject({ state: "merged", effect: null });
    await w.night();
    expect(await w.read(fix.id)).toMatchObject({ state: "merged", effect: "none" });
    const again = await w.fix("api", "has-license");
    expect(again).toMatchObject({ state: "open", pullRequest: { number: 2 }, findingId: fix.findingId });
  }, 120_000);
});

describe("W11: the same fix everywhere", () => {
  test("the diff of the pull request is the diff lr fix prints for the same content and catalog", async () => {
    const w = await ready();
    const checkout = join(await mkdtemp(join(tmpdir(), "lr-w11-")), "api");
    try {
      await mkdir(join(checkout, "scripts"), { recursive: true });
      await writeFile(join(checkout, "README.md"), "# api\n");
      await writeFile(join(checkout, ".gitignore"), "node_modules\n");
      await writeFile(join(checkout, "scripts/run.sh"), "#!/bin/sh\n");
      for (const recipe of ["has-license", "ignores-env"]) {
        const fix = await w.fix("api", recipe);
        expect(fix.state).toBe("open");
        const served = (await w.api(`/fixes/${fix.id}/diff`)).body.diff as string;
        const local = Bun.spawn(
          [
            process.execPath,
            LR,
            "fix",
            "--recipe",
            recipe,
            "--repo",
            checkout,
            "--control-repo",
            w.control,
            "--no-standard",
            "--format",
            "json",
          ],
          { env: { PATH: process.env.PATH ?? "", NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" },
        );
        const printed = JSON.parse(await new Response(local.stdout).text()) as { status: string; diff: string };
        expect(printed.status).toBe("fixed");
        expect(served).toBe(printed.diff);
        // And what the pull request changes is that change: the file as the diff leaves it.
        const delivered = w.fake.git.diffOf("api", fix.pullRequest.number);
        expect(Object.keys(delivered)).toHaveLength(1);
        for (const [path, content] of Object.entries(delivered))
          (expect(served).toContain(`+++ b/${path}\n`), expect(served).toContain(`+${String(content).trimEnd().split("\n").at(-1)}\n`));
      }
    } finally {
      await rm(join(checkout, ".."), { recursive: true, force: true });
    }
  }, 120_000);
});

describe("W3: never a pull request that does not fix", () => {
  test("every way a fix can be wrong ends in a reason, and in no request at all", async () => {
    const w = await ready({
      config: config({ mode: "read-write", remediation: "  maxFiles: 3\n  maxChangeSetMb: 0.001\n  forbiddenPaths: ['secrets/**']\n" }),
      files: {
        "recipes/throws.ts": code("throws", `throw new Error("boom");`),
        "recipes/empty.ts": code("empty", described),
        "recipes/outside.ts": code("outside", `ctx.changes.write("../outside.txt", "x"); ${described}`),
        "recipes/git-dir.ts": code(
          "git-dir",
          `ctx.changes.write(".git/config", "x"); ctx.changes.write("FIXED-git-dir", "x"); ${described}`,
        ),
        "recipes/too-many.ts": code(
          "too-many",
          `for (const n of [1, 2, 3]) ctx.changes.write("f" + n, "x"); ctx.changes.write("FIXED-too-many", "x"); ${described}`,
        ),
        "recipes/too-big.ts": code("too-big", `ctx.changes.write("FIXED-too-big", "x".repeat(2000)); ${described}`),
        "recipes/no-effect.ts": code("no-effect", `ctx.changes.write("UNRELATED.md", "x"); ${described}`),
        "recipes/untitled.ts": code("untitled", `ctx.changes.write("FIXED-untitled", "x"); return {};`),
        "recipes/workflow.ts": code(
          "workflow",
          `ctx.changes.write(".github/workflows/ci.yml", "on: push"); ctx.changes.write("FIXED-workflow", "x"); ${described}`,
        ),
        "recipes/forbidden.ts": code(
          "forbidden",
          `ctx.changes.write("secrets/key", "x"); ctx.changes.write("FIXED-forbidden", "x"); ${described}`,
        ),
        "recipes/breaks-other.ts": `export default {
  id: "breaks-other", version: "1.0.0", title: "breaks-other", description: "Its fix breaks what it depends on.", severity: "low",
  inputs: ["content"], dependsOn: ["has-readme"],
  async check(ctx) { return (await ctx.files.exists("FIXED-breaks-other")) ? { status: "pass" } : { status: "fail", message: "Not fixed yet" }; },
  async fix(ctx) { ctx.changes.delete("README.md"); ctx.changes.write("FIXED-breaks-other", "x"); ${described} },
};
`,
        "recipes/has-readme.ts": `export default {
  id: "has-readme", version: "1.0.0", title: "has-readme", description: "There is a README.", severity: "low", inputs: ["content"],
  async check(ctx) { return (await ctx.files.exists("README.md")) ? { status: "pass" } : { status: "fail", message: "No README" }; },
};
`,
      },
    });
    const expected: Record<string, RegExp> = {
      throws: /^The fix threw: boom$/,
      empty: /The fix produced an empty change set/,
      outside: /outside|\.\./,
      "git-dir": /\.git/,
      "too-many": /The fix changes 4 files; the limit is 3/,
      "too-big": /The fix writes 2000 bytes; the limit is 1048/,
      "no-effect": /with the change set applied, the check reports fail instead of pass/,
      untitled: /non-empty title and body/,
      workflow: /The fix touches \.github\/workflows\/ci\.yml: a fix may not change workflow files here/,
      forbidden: /The fix touches secrets\/key: remediation\.forbiddenPaths forbids it \("secrets\/\*\*"\)/,
      "breaks-other": /its dependency "has-readme" reports fail instead of pass/,
    };
    for (const [recipe, reason] of Object.entries(expected)) {
      const fix = await w.fix("web", recipe);
      expect(`${recipe}: ${fix.state}`).toBe(`${recipe}: rejected`);
      expect(fix.reason, recipe).toMatch(reason);
      expect(fix.pullRequest).toBeNull();
    }
    // Recorded against the recipe, and nothing was ever sent.
    const rejected = (await w.api("/fixes?state=rejected&limit=500")).body.items;
    expect(rejected.map((item: Json) => item.recipeId).sort()).toEqual(Object.keys(expected).sort());
    expect(w.fake.git.writes).toEqual([]);
    expect(w.fake.git.pulls("web")).toEqual([]);

    // A recipe without a fix, one that does not fail, and one that does not exist are said at once.
    expect((await w.propose("web", "has-readme")).body.error).toMatchObject({ code: "no_fix" });
    expect((await w.propose("docs", "has-license")).body.error).toMatchObject({ code: "not_failing" });
    expect((await w.propose("web", "no-such-recipe")).status).toBe(404);
  }, 240_000);

  test("a workflow file is changed only where the connection allows it and the App may", async () => {
    const files = {
      "recipes/workflow.ts": code(
        "workflow",
        `ctx.changes.write(".github/workflows/ci.yml", "on: push\\n"); ctx.changes.write("FIXED-workflow", "x"); ${described}`,
      ),
    };
    // Allowed by the control repo, and the App was not granted it: still refused, and by name.
    const w = await ready({ config: config({ mode: "read-write", allowWorkflows: true }), files });
    expect((await w.api("/remediation")).body.connections[0]).toMatchObject({ mode: "read-write", workflows: false });
    expect(await w.fix("web", "workflow")).toMatchObject({ state: "rejected" });
    expect(w.fake.git.writes).toEqual([]);

    w.fake.installationPermissions = { ...w.fake.installationPermissions, workflows: "write" };
    await until(async () => (await w.api("/remediation")).body.connections[0].workflows === true);
    const fix = await w.fix("web", "workflow");
    expect(fix).toMatchObject({ state: "open" });
    expect(Object.keys(w.fake.git.diffOf("web", 1)).sort()).toEqual([".github/workflows/ci.yml", "FIXED-workflow"]);
    // The token that wrote it was the only one that could, and only there.
    const token = w.fake.tokens.get(w.fake.git.writes[0]?.token as string);
    expect(token).toMatchObject({
      repositories: ["web"],
      permissions: { contents: "write", pull_requests: "write", workflows: "write", metadata: "read" },
    });
  }, 120_000);
});

describe("W4: exactly one", () => {
  test("asked twice, and by two people at once: one fix, one branch, one pull request", async () => {
    const w = await ready();
    const [first, second] = await Promise.all([w.propose("api", "has-license"), w.propose("api", "has-license")]);
    expect([first.status, second.status].sort()).toEqual([202, 409]);
    const refused = first.status === 409 ? first : second;
    expect(refused.body.error.code).toBe("fix_in_progress");
    await w.settle();
    const again = await w.propose("api", "has-license");
    expect(again.status).toBe(409);
    expect(again.body.error.message).toContain("its pull request is https://github.com/acme/api/pull/1");
    expect(w.fake.git.pulls("api")).toHaveLength(1);
    expect(Object.keys(w.fake.git.branches("api"))).toEqual(["lanterna-rubra/has-license"]);
    // Only a run of the refused request was rolled back with it: no run without a fix.
    const runs = await w.installation.db.selectFrom("run").select("id").where("kind", "=", "fix").execute();
    expect(runs).toHaveLength(1);
  }, 120_000);

  test("two remediators: one leads, the other stands by, and takes over when the first disappears", async () => {
    const w = await ready();
    const second = w.installation.addRemediator();
    expect(await second.tick()).toBe("standby");
    expect((await w.fix("api", "has-license")).state).toBe("open");
    const first = w.installation.remediators[0] as TestInstallation["remediators"][number];
    await first.kill();
    await w.installation.db.deleteFrom("lease").where("name", "=", "remediator").execute();
    await until(async () => (await w.api("/remediation")).body.remediator.leader === second.id);
    expect((await w.fix("web", "has-license")).state).toBe("open");
    expect([first.delivered, second.delivered]).toEqual([1, 1]);
    expect(w.fake.git.pulls("api")).toHaveLength(1);
    expect(w.fake.git.pulls("web")).toHaveLength(1);
  }, 120_000);

  for (const step of ["commit", "pull_request", "label"]) {
    test(`a remediator that dies right after "${step}" is finished by the next one, without doing anything twice`, async () => {
      const w = await world({ remediator: false });
      w.fake.git.addLabel("api", "lanterna-rubra");
      const doomed = w.installation.addRemediator({
        onStep: async (done) => {
          if (done === step) await doomed.kill().catch(() => {});
        },
      });
      // kill() waits for the loop it is called from: let it go on by itself.
      const original = doomed.kill.bind(doomed);
      doomed.kill = async () => {
        void original();
      };
      await w.night("full");
      await until(async () => (await w.api("/remediation")).body.connections[0].checkedAt !== null);
      const asked = await w.propose("api", "has-license");
      expect(asked.status).toBe(202);
      // The run waits for a delivery that will not finish: drive it from the side.
      let driving = true;
      const driver = (async () => {
        while (driving) {
          await w.installation.scheduler.tick();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      })();
      try {
        await until(async () =>
          w.fake.git.writes.some((write) => write.kind === (step === "commit" ? "ref" : step === "pull_request" ? "pull" : "label")),
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect((await w.read(asked.body.id)).state).toBe("delivering");
        const before = w.writes();

        // The process is gone and its lease runs out; another one starts.
        await w.installation.db.deleteFrom("lease").where("name", "=", "remediator").execute();
        const next = w.installation.addRemediator();
        await until(async () => (await w.read(asked.body.id)).state === "open");
        expect(next.delivered).toBe(1);
        // Whatever was done is found, not done again: across both, every request was made once.
        expect(w.writes()).toEqual({ tree: 1, commit: 1, ref: 1, pull: 1, label: 1 });
        if (step === "label") expect(w.writes()).toEqual(before);
        expect(w.fake.git.pulls("api")).toHaveLength(1);
        expect(Object.keys(w.fake.git.branches("api"))).toEqual(["lanterna-rubra/has-license"]);
      } finally {
        driving = false;
        await driver;
      }
      await w.settle();
    }, 120_000);
  }
});

describe("W5: the engine follows what happened", () => {
  test("closed by a person: declined, a cool-down — and a person may ask anyway", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license");
    w.fake.git.close("api", 1, "alice");
    const mark = w.fake.git.writes.length;
    await w.night();
    const declined = await w.read(fix.id);
    expect(declined.state).toBe("declined");
    expect(declined.reason).toMatch(/^Declined; nothing is proposed by itself before \d{4}-\d\d-\d\d\.$/);
    // The branch was ours and nobody else's: it is taken away. Nothing else was written.
    expect(w.fake.git.branches("api")).toEqual({});
    expect(w.writes(mark)).toEqual({ ref_delete: 1 });

    const can = (await w.api(`/repositories/${await w.repositoryId("api")}/recipes/has-license/fix`)).body;
    expect(can).toMatchObject({ canPropose: false, refusal: { code: "declined" }, last: { id: fix.id, state: "declined" } });
    expect(can.declinedUntil).not.toBeNull();
    const refused = await w.propose("api", "has-license");
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("declined");
    // T10: a person may override, and that it was overridden is on record.
    const again = await w.fix("api", "has-license", { override: true });
    expect(again).toMatchObject({ state: "open", pullRequest: { number: 2 } });
    const audit = (await w.api("/audit-log?limit=500")).body.items.filter((entry: Json) => entry.action === "fix.propose");
    expect(audit.map((entry: Json) => entry.detail.overrodeCooldown ?? false).sort()).toEqual([false, true]);
  }, 120_000);

  test("once the cool-down is over a fix can be proposed again without overriding anything", async () => {
    const w = await ready();
    await w.fix("api", "has-license");
    // Closed forty days ago; the cool-down is thirty.
    w.fake.clock = () => new Date(Date.now() - 40 * 86_400_000);
    w.fake.git.close("api", 1, "alice");
    w.fake.clock = () => new Date();
    await w.night();
    expect((await w.fix("api", "has-license")).state).toBe("open");
  }, 120_000);

  test("a branch deleted by a person is a person saying no", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license");
    w.fake.git.removeBranch("api", "lanterna-rubra/has-license", "alice");
    const mark = w.fake.git.writes.length;
    await w.night();
    expect((await w.read(fix.id)).state).toBe("declined");
    expect(w.fake.git.writes.length).toBe(mark);
  }, 120_000);

  test("a person's commits on the branch: never moved, never deleted, whatever changes", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license");
    const theirs = w.fake.git.pushTo("api", "lanterna-rubra/has-license", { LICENSE: "Our own words.\n" }, "alice");
    await w.night();
    expect(await w.read(fix.id)).toMatchObject({ state: "open", takenOver: true });

    // The recipe changes: an untouched pull request would be updated. This one is not.
    await updateControlRepo(w.control, { "recipes/has-license.yml": license("2.0.0") });
    const mark = w.fake.git.writes.length;
    await w.night();
    expect(await w.read(fix.id)).toMatchObject({ state: "open", takenOver: true });
    expect(w.fake.git.branches("api")).toEqual({ "lanterna-rubra/has-license": theirs });
    expect(w.fake.git.writes.length).toBe(mark);

    // The finding is resolved another way: said once, on the pull request, and left to its owner.
    w.fake.push("api", { LICENSE: "MIT\n" });
    await w.night();
    await w.night();
    const pull = w.fake.git.pull("api", 1);
    expect(pull.state).toBe("open");
    expect(pull.comments).toHaveLength(1);
    expect(pull.comments[0]?.body).toContain("it is left open for you to decide");
    expect(w.fake.git.branches("api")).toEqual({ "lanterna-rubra/has-license": theirs });
    expect(w.writes(mark)).toEqual({ comment: 1 });
  }, 120_000);

  test("GitHub's Update branch leaves the pull request the engine's", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license");
    w.fake.push("api", { "docs/notes.md": "notes\n" });
    const merged = w.fake.git.updateBranch("api", 1);
    await w.night();
    expect(await w.read(fix.id)).toMatchObject({ state: "open", takenOver: false });
    const row = await w.installation.db.selectFrom("fix_attempt").select("pushed_sha").where("id", "=", fix.id).executeTakeFirstOrThrow();
    expect(row.pushed_sha).toBe(merged);
  }, 120_000);

  test("resolved another way — by hand, by an exemption, by no longer being applied: closed, with the reason", async () => {
    const w = await ready();
    const byHand = await w.fix("api", "has-license");
    const exempted = await w.fix("web", "has-license");
    const dropped = await w.fix("web", "ignores-env");
    w.fake.push("api", { LICENSE: "MIT\n" });
    await updateControlRepo(w.control, {
      "exemptions/web.yml": `apiVersion: lanterna-rubra/v1\nkind: Exemption\nmetadata:\n  name: web-license\nspec:\n  recipe: has-license\n  repos: ['github:acme/web']\n  reason: Being relicensed.\n  expires: ${new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10)}\n`,
      "recipes/ignores-env.yml": null,
    });
    const mark = w.fake.git.writes.length;
    const run = await w.night();
    expect(run.health.remediation.reconciled).toMatchObject({ checked: 3, obsolete: 3 });
    const reasons = {
      [byHand.id]: "The check passes now: the finding was resolved another way.",
      [exempted.id]: "An exemption covers this recipe here now.",
      [dropped.id]: 'The catalog has no recipe "ignores-env".',
    };
    for (const [id, reason] of Object.entries(reasons)) {
      const fix = await w.read(Number(id));
      expect(fix).toMatchObject({ state: "obsolete", reason });
      const pull = w.fake.git.pull(fix.repository.split("/")[1], fix.pullRequest.number);
      expect(pull).toMatchObject({ state: "closed", merged: false, closedBy: "lanterna-rubra[bot]" });
      expect(pull.comments.at(-1)?.body).toBe(`${reason}\n\nClosing this pull request: it is no longer needed.`);
    }
    expect(w.fake.git.branches("api")).toEqual({});
    expect(w.fake.git.branches("web")).toEqual({});
    expect(w.writes(mark)).toEqual({ comment: 3, pull_close: 3, ref_delete: 3 });
    // Closed by the engine is not declined: nothing cools down.
    const findings = await w.installation.db.selectFrom("finding").select("declined_until").execute();
    expect(findings.every((finding) => finding.declined_until === null)).toBe(true);
  }, 120_000);

  test("the fix mode is set to disabled: the pull request is closed, and none can be asked for", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license");
    await updateControlRepo(w.control, {
      "policies/all.yml": `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: all\nspec:\n  recipes:\n    - id: has-license\n      enforcement: enforced\n      fix:\n        mode: disabled\n    - id: ignores-env\n      enforcement: enforced\n`,
    });
    await w.night();
    expect(await w.read(fix.id)).toMatchObject({ state: "obsolete", reason: 'The policy "all" disables the fix of "has-license" here.' });
    expect((await w.propose("api", "has-license")).body.error).toMatchObject({ code: "fix_disabled" });
  }, 120_000);

  test("a new version of the recipe: the pull request is updated in place", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license");
    const first = w.fake.git.pull("api", 1).headSha;
    await updateControlRepo(w.control, {
      "recipes/has-license.yml": license("2.0.0"),
      "templates/license.hbs": "Copyright (c) the people of {{repo.name}}\n",
    });
    const mark = w.fake.git.writes.length;
    const run = await w.night();
    expect(run.health.remediation).toMatchObject({ reconciled: { updating: 1 }, fixes: { open: 1 } });
    const updated = await w.read(fix.id);
    expect(updated).toMatchObject({ id: fix.id, state: "open", pullRequest: { number: 1 }, takenOver: false });
    expect(updated.changeSetHash).not.toBe(fix.changeSetHash);
    const pull = w.fake.git.pull("api", 1);
    expect(pull.state).toBe("open");
    expect(pull.headSha).not.toBe(first);
    expect(w.fake.git.diffOf("api", 1)).toEqual({ LICENSE: "Copyright (c) the people of api\n" });
    expect(readFooter(pull.body)).toMatchObject({ version: "2.0.0", changeSet: updated.changeSetHash });
    expect(pull.comments.at(-1)?.body).toContain("generated again");
    // Still one pull request and one branch; the branch was moved, not made again.
    expect(w.fake.git.pulls("api")).toHaveLength(1);
    expect(w.writes(mark)).toEqual({ tree: 1, commit: 1, ref_move: 1, pull_update: 1, comment: 1 });
    // And a night later there is nothing left to do.
    const later = w.fake.git.writes.length;
    await w.night();
    expect(w.fake.git.writes.length).toBe(later);
  }, 120_000);

  test("it can no longer be merged: generated again on the new head", async () => {
    const w = await ready();
    const fix = await w.fix("api", "ignores-env");
    expect(w.fake.git.diffOf("api", 1)).toEqual({ ".gitignore": "node_modules\n.env\n" });
    // Somebody changes the same file, and it still does not ignore .env.
    const head = w.fake.push("api", { ".gitignore": "node_modules\ncoverage\n" });
    const run = await w.night();
    expect(run.health.remediation.reconciled).toMatchObject({ updating: 1 });
    const updated = await w.read(fix.id);
    expect(updated).toMatchObject({ state: "open", baseSha: head, pullRequest: { number: 1 } });
    expect(w.fake.git.diffOf("api", 1)).toEqual({ ".gitignore": "node_modules\ncoverage\n.env\n" });
    expect(w.fake.git.commitOf("api", w.fake.git.pull("api", 1).headSha)?.parents).toEqual([head]);
  }, 120_000);

  test("a base that merely moved is left alone", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license");
    w.fake.push("api", { "src/index.ts": "export {};\n" });
    const mark = w.fake.git.writes.length;
    await w.night();
    expect(await w.read(fix.id)).toMatchObject({ state: "open", baseSha: fix.baseSha });
    expect(w.fake.git.writes.length).toBe(mark);
  }, 120_000);

  test("the repository is archived, or leaves the scope: abandoned, and nothing is written", async () => {
    const w = await ready();
    const archived = await w.fix("api", "has-license");
    const gone = await w.fix("web", "has-license");
    w.fake.update("api", { archived: true });
    w.fake.remove("web");
    const mark = w.fake.git.writes.length;
    await w.night();
    expect(await w.read(archived.id)).toMatchObject({ state: "abandoned" });
    expect(await w.read(gone.id)).toMatchObject({ state: "abandoned" });
    expect(w.fake.git.writes.length).toBe(mark);
  }, 120_000);
});

describe("guardrails for a fix a person asks for", () => {
  test("the kill switch stops every write at once, also for work under way — and resuming completes it", async () => {
    const w = await world({ remediator: false });
    const remediator = w.installation.addRemediator({
      // The operator presses the switch while the delivery is between two requests.
      onStep: async (step) => {
        if (step === "commit")
          expect((await w.api("/remediation/pause", { body: { reason: "An incident." } })).body).toEqual({ paused: true, changed: true });
      },
    });
    await w.night("full");
    await until(async () => (await w.api("/remediation")).body.connections[0].checkedAt !== null);
    const asked = await w.propose("api", "has-license");
    const run = await (async () => {
      await w.settle();
      return (await w.api(`/runs/${asked.body.runId}`)).body;
    })();
    expect(run.health.remediation).toMatchObject({ paused: false, left: "Remediation is paused: verified fixes wait to be delivered." });
    // The branch was made; nothing after it.
    expect(w.writes()).toEqual({ tree: 1, commit: 1, ref: 1 });
    expect((await w.read(asked.body.id)).state).toBe("delivering");
    expect((await w.api("/remediation")).body).toMatchObject({
      paused: true,
      pausedByConfiguration: false,
      pausedByOperator: { by: "omar", reason: "An incident." },
    });
    // While it is paused nothing can be asked for, and nights write nothing.
    expect((await w.propose("web", "has-license")).body.error).toMatchObject({ code: "paused" });
    await w.night();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(w.writes()).toEqual({ tree: 1, commit: 1, ref: 1 });

    expect((await w.api("/remediation/resume", { method: "POST" })).body).toEqual({ paused: false, changed: true });
    await until(async () => (await w.read(asked.body.id)).state === "open");
    // Completed, not begun again.
    expect(w.writes()).toEqual({ tree: 1, commit: 1, ref: 1, pull: 1 });
    expect(remediator.delivered).toBe(1);
    const actions = (await w.api("/audit-log?limit=500")).body.items.map((entry: Json) => `${entry.actor} ${entry.action}`);
    expect(actions).toEqual(expect.arrayContaining(["omar remediation.pause", "omar remediation.resume"]));
  }, 120_000);

  test("remediation.paused in the control repo stops it too, and no operator can resume that", async () => {
    const w = await ready({ config: config({ mode: "read-write", remediation: "  paused: true\n" }) });
    expect((await w.propose("api", "has-license")).body.error).toMatchObject({ code: "paused" });
    expect((await w.api("/remediation/resume", { method: "POST" })).body).toEqual({ paused: true, changed: false });
    expect(w.fake.git.writes).toEqual([]);
  }, 120_000);

  test("dry-run mode: generated, verified, shown — and nothing delivered", async () => {
    const w = await ready({ config: config({ mode: "read-write", remediation: "  dryRun: true\n" }) });
    const fix = await w.fix("api", "has-license");
    expect(fix).toMatchObject({
      state: "dry_run",
      reason: "remediation.dryRun is on: nothing is delivered.",
      diffAvailable: true,
      pullRequest: null,
    });
    expect(w.fake.git.writes).toEqual([]);
    // It ended: another can be asked for.
    expect((await w.fix("api", "has-license")).state).toBe("dry_run");
  }, 120_000);

  test("a repository has no more open pull requests of ours than the limit", async () => {
    const w = await ready({ config: config({ mode: "read-write", remediation: "  maxOpenPerRepository: 1\n" }) });
    expect((await w.fix("api", "has-license")).state).toBe("open");
    const refused = await w.propose("api", "ignores-env");
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "repository_limit" });
    // Another repository has a limit of its own.
    expect((await w.fix("web", "ignores-env")).state).toBe("open");
  }, 120_000);
});

describe("delivery that the provider does not simply accept", () => {
  test("a request refused for good ends the fix with the provider's reason, leaves nothing behind, and is not tried again", async () => {
    const w = await ready();
    w.fake.git.forbidBranches("api", /^lanterna-rubra\//);
    const fix = await w.fix("api", "has-license");
    expect(fix.state).toBe("failed");
    expect(fix.reason).toMatch(/^The provider refused: /);
    expect(fix.pullRequest).toBeNull();
    expect(w.fake.git.branches("api")).toEqual({});
    expect(w.fake.git.pulls("api")).toEqual([]);
    const requests = w.fake.git.writes.length;
    await w.night();
    expect(w.fake.git.writes.length).toBe(requests);
    // It ended: when the rule is gone, a person can ask again.
    expect((await w.propose("api", "has-license")).status).toBe(202);
    await w.settle();
  }, 120_000);

  test("a request that fails in passing is made again, and the delivery completes once", async () => {
    const w = await ready();
    // More failures than the client repeats a request by itself: the delivery as a whole is put off and taken up again.
    w.fake.failNext(/^POST \/repos\/acme\/api\/pulls$/, 502, 5);
    const fix = await w.fix("api", "has-license");
    expect(fix).toMatchObject({ state: "open", pullRequest: { number: 1 } });
    expect(w.installation.logs.filter((line) => line.message === "delivery failed; it will be tried again").length).toBeGreaterThanOrEqual(
      1,
    );
    // The branch was made once; only the request that failed was repeated.
    expect(w.writes()).toEqual({ tree: 1, commit: 1, ref: 1, pull: 1 });
    expect(w.fake.git.pulls("api")).toHaveLength(1);
  }, 120_000);

  test("the content of a change is dropped some time after its fix ended; its hash stays", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license", { preview: true });
    expect((await w.api(`/fixes/${fix.id}/diff`)).body).toMatchObject({ available: true });
    await w.installation.db
      .updateTable("fix_attempt")
      .set({ ended_at: new Date(Date.now() - 31 * 86_400_000) })
      .where("id", "=", fix.id)
      .execute();
    await w.night();
    const later = await w.read(fix.id);
    expect(later).toMatchObject({ state: "dry_run", diffAvailable: false, changeSetHash: fix.changeSetHash });
    expect((await w.api(`/fixes/${fix.id}/diff`)).body).toMatchObject({ available: false, diff: "", changeSetHash: fix.changeSetHash });
  }, 120_000);
});

describe("W9: only the remediator can write", () => {
  test("every write carries a token minted for that one repository; nothing else ever holds one that can write", async () => {
    const w = await ready();
    await w.fix("api", "has-license");
    await w.fix("web", "ignores-env");
    w.fake.git.close("web", 1, "alice");
    await w.night();

    expect(w.fake.git.writes.length).toBeGreaterThan(8);
    for (const write of w.fake.git.writes) {
      const token = w.fake.tokens.get(write.token);
      expect(token?.repositories, `${write.kind} in ${write.repository}`).toEqual([write.repository]);
      expect(token?.permissions).toEqual({ contents: "write", pull_requests: "write", metadata: "read" });
    }
    // Every other token the App ever issued — the scheduler's own, the ones workers were handed
    // for scans and for generating fixes — can read and nothing else.
    const writers = new Set(w.fake.git.writes.map((write) => write.token));
    const others = [...w.fake.tokens].filter(([token]) => !writers.has(token));
    expect(others.length).toBeGreaterThan(5);
    for (const [, token] of others) {
      const levels = new Set(Object.values(token.permissions));
      // A write token minted to read a pull request's files is still the remediator's, and for one repository.
      if (levels.has("write")) expect(token.repositories).toHaveLength(1);
      else expect([...levels]).toEqual(["read"]);
    }
    const unscoped = [...w.fake.tokens.values()].filter((token) => token.repositories === undefined);
    expect(unscoped.length).toBeGreaterThan(0);
    for (const token of unscoped) expect(Object.values(token.permissions).every((level) => level === "read")).toBe(true);
  }, 120_000);

  test("a token that reads is refused when it writes, and a write token is refused in another repository", async () => {
    const w = await ready();
    const fix = await w.fix("api", "has-license");
    expect(fix.state).toBe("open");
    const write = w.fake.git.writes[0]?.token as string;
    const read = [...w.fake.tokens].find(
      ([, token]) => token.repositories?.[0] === "api" && token.permissions.contents === "read",
    )?.[0] as string;
    const post = (token: string, repository: string) =>
      fetch(`${w.fake.url}/repos/acme/${repository}/git/refs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ref: "refs/heads/sneaky", sha: w.fake.headSha(repository) }),
      }).then((response) => response.status);
    expect(await post(read, "api")).toBe(403);
    expect(await post(write, "web")).toBeGreaterThanOrEqual(403);
    expect(w.fake.git.branches("web")).toEqual({});
  }, 120_000);
});

describe("the command line", () => {
  test("lr server fix, fixes and remediation: ask, look, and stop", async () => {
    const w = await ready();

    // Only the change: printed as a diff, and nothing is written anywhere.
    const preview = await w.lr(["server", "fix", "acme/api", "has-license", "--preview"]);
    expect(`${preview.code} ${preview.stderr}`).toBe("0 ");
    expect(preview.stdout).toContain("fix 1  has-license on acme/api: change only");
    expect(preview.stdout).toContain("files: 1 added — LICENSE");
    expect(preview.stdout).toContain("+++ b/LICENSE\n@@ -0,0 +1,1 @@\n+Copyright (c) the owners of api");
    expect(w.fake.git.writes).toEqual([]);

    // The pull request.
    const asked = await w.lr(["server", "fix", "api", "has-license", "--wait"]);
    expect(`${asked.code} ${asked.stderr}`).toBe("0 ");
    expect(asked.stdout).toContain("fix 2  has-license on acme/api: open");
    expect(asked.stdout).toContain("pull request: https://github.com/acme/api/pull/1");
    expect(w.fake.git.pulls("api")).toHaveLength(1);

    // Asked again: the server's own words, and exit code 2.
    const again = await w.lr(["server", "fix", "acme/api", "has-license"]);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain("The server answered 409:");
    expect(again.stderr).toContain("https://github.com/acme/api/pull/1");

    const list = await w.lr(["server", "fixes"]);
    expect(list.stdout).toMatch(/^ {4}2 {2}open {8}acme\/api has-license {2}https:\/\/github.com\/acme\/api\/pull\/1$/m);
    expect(list.stdout).toMatch(/^ {4}1 {2}change only acme\/api has-license/m);
    expect((await w.lr(["server", "fixes", "--state", "open", "--repository", "acme/web"])).stdout).toContain("No fixes.");
    const one = await w.lr(["server", "fixes", "--id", "2", "--diff"]);
    expect(one.stdout).toContain("delivering → open");
    expect(one.stdout).toContain("+Copyright (c) the owners of api");
    const json = JSON.parse((await w.lr(["server", "fixes", "--state", "open", "--format", "json"])).stdout);
    expect(json).toMatchObject({
      schemaVersion: 2,
      command: "server fixes",
      fixes: [{ id: 2, state: "open", pullRequest: { number: 1 } }],
    });

    // The switch.
    const status = await w.lr(["server", "remediation"]);
    expect(status.stdout).toContain("Writing is not paused.");
    expect(status.stdout).toContain("connection main: read-write");
    expect(status.stdout).toContain("fixes: 1 open, 1 change only");
    const paused = await w.lr(["server", "remediation", "pause", "--reason", "An incident."]);
    expect(paused.stdout).toContain("Paused: nothing is written from now on.");
    expect(paused.stdout).toMatch(/Writing is PAUSED by omar at \S+ — An incident\./);
    const refused = await w.lr(["server", "fix", "acme/web", "has-license"]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("paused");
    expect((await w.lr(["server", "remediation", "resume"])).stdout).toContain("Resumed.");
    expect((await w.lr(["server", "remediation", "frobnicate"])).code).toBe(3);

    // A fix that is rejected is exit code 2, with the reason.
    await updateControlRepo(w.control, { "recipes/throws.ts": code("throws", `throw new Error("boom");`) });
    await w.night();
    const rejected = await w.lr(["server", "fix", "acme/web", "throws", "--wait"]);
    expect(rejected.code).toBe(2);
    expect(rejected.stdout).toContain("REJECTED");
    expect(rejected.stdout).toContain("The fix threw: boom");
  }, 180_000);
});
