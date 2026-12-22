import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FakeGitHub, generateEstate } from "@lanterna-rubra/provider-github/fake";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";
import { sql } from "kysely";

import { openApiDocument } from "../src/api/openapi.ts";
import { routes } from "../src/api/routes.ts";
import { memoryLogger } from "../src/log.ts";
import { type RunningServer, startServer } from "../src/main.ts";
import { readSettings } from "../src/settings.ts";
import { configYaml } from "../src/testing.ts";
import { API_TOKEN, appKeys, controlRepoFiles, TEST_ISOLATION, until } from "./support.ts";

// Responses are checked by the assertions, not by the compiler.
type Json = any;

/**
 * A whole installation in one process — API, scheduler, worker, real sandbox processes and a
 * real PostgreSQL — in front of the fake GitHub API, started the way an operator starts it:
 * from environment variables and a control repo that lives in the organization.
 */
describe("an installation in front of the GitHub API", () => {
  let fake: FakeGitHub;
  let database: TestDatabase;
  let server: RunningServer;
  let workDir: string;
  const keys = appKeys();
  const { log, lines } = memoryLogger();

  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${server.url}/api/v1${path}`, {
      ...init,
      headers: { authorization: `Bearer ${API_TOKEN}`, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
    });
    return { status: response.status, body: (await response.json()) as Json };
  };
  const finished = (after = 0) =>
    until(async () => {
      const status = await api("/status");
      const run = status.body.lastFinishedRun as { id: number } | null;
      return status.body.currentRun === null && run !== null && run.id > after
        ? (run as { id: number; status: string; health: Json; kind: string; trigger: string })
        : undefined;
    });

  beforeAll(async () => {
    fake = new FakeGitHub({ owner: "acme", appPublicKey: keys.publicKey }).start();
    generateEstate(fake, 24);
    fake.addRepository({ name: "lanterna-control", files: await controlRepoFiles(configYaml()), description: "Control repo" });
    database = await testDatabase({ migrate: false, poolSize: 5 });
    workDir = await mkdtemp(join(tmpdir(), "lr-server-"));
    const settings = readSettings("all", {
      LR_DATABASE_URL: database.url,
      LR_CONTROL_REPO: "https://github.com/acme/lanterna-control",
      LR_GITHUB_APP_ID: "4242",
      LR_GITHUB_PRIVATE_KEY: keys.privateKey,
      LR_GITHUB_API_URL: fake.url,
      LR_API_TOKENS: `ci:${API_TOKEN}`,
      LR_PORT: "0",
      LR_PROVIDER_POINTS_PER_MINUTE: "0",
      LR_HOST: "127.0.0.1",
      LR_WORK_DIR: workDir,
      LR_ISOLATION: TEST_ISOLATION,
    });
    server = await startServer(settings, { log, scheduler: { tickMs: 50, pollMs: 25 }, worker: { pollMs: 25 } });
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
    await fake?.stop();
    await database?.close();
    if (workDir) await rm(workDir, { recursive: true, force: true });
  });

  test("the first night happens by itself: catalog built, inventory discovered, everything evaluated", async () => {
    const run = await finished();
    expect(run).toMatchObject({ status: "completed", kind: "full", trigger: "startup" });
    // 25 repositories; one in fifty is archived and one in ninety-seven a fork — none here.
    expect(run.health.repositories).toEqual({ inScope: 25, planned: 25, evaluated: 25, failed: 0, carriedForward: 0 });
    expect(run.health.errors).toEqual({});
    const recipes = await api("/recipes");
    const ids = (recipes.body.items as Array<{ id: string; origin: string }>).map((recipe) => recipe.id);
    // The organization's four recipes, and no others: the server has none of its own.
    expect(ids.sort()).toEqual(["codeowners-are-members", "gitignore-exists", "has-ci", "has-readme"]);
    expect(run.health.pairs.total).toBe(25 * ids.length);
    // One paged inventory query, the directory, and per repository one token and one archive.
    expect(run.health.apiCalls.main["content.archive"]).toBe(25);
  }, 120_000);

  test("results come from the code recipe whose dependency was installed from the lockfile", async () => {
    const results = await api("/recipes/codeowners-are-members/results?limit=500");
    const byStatus = Object.groupBy(results.body.items as Array<{ status: string }>, (item) => item.status);
    // Every sixth generated repository has a CODEOWNERS naming a member.
    expect(byStatus.pass?.length).toBe(4);
    expect(byStatus.not_applicable?.length).toBe(21);
    fake.members = ["bob", "carol"];
    const before = (await finished()).id;
    expect((await api("/runs", { method: "POST", body: "{}" })).status).toBe(202);
    const run = await finished(before);
    expect(run.health.pairs.stale).toBe(25); // the one recipe that declares `org`
    const after = await api("/recipes/codeowners-are-members/results?status=fail");
    expect((after.body.items as Array<{ message: string }>).map((item) => item.message)).toEqual(
      Array(4).fill("alice left the organization"),
    );
  }, 120_000);

  test("every endpoint answers as the OpenAPI document says, and none answers without a token", async () => {
    const repositoryId = ((await api("/repositories?q=service-00006")).body.items as Array<{ id: number }>)[0]?.id;
    const runId = (await finished()).id;
    const version = (await api("/status")).body.activeCatalogVersionId;
    // A recipe with a fix that fails somewhere: every fourth generated repository has no .gitignore.
    const unfixed = ((await api("/recipes/gitignore-exists/results?status=fail&limit=1")).body.items as Array<{ repositoryId: number }>)[0]
      ?.repositoryId;
    const samples: Record<string, { path: string; body?: string }> = {
      // Only the change is asked for: this installation does not say it may write.
      "post /repositories/{id}/recipes/{recipeId}/fix": {
        path: `/repositories/${unfixed}/recipes/gitignore-exists/fix`,
        body: JSON.stringify({ preview: true }),
      },
      "get /repositories/{id}/recipes/{recipeId}/fix": { path: `/repositories/${unfixed}/recipes/gitignore-exists/fix` },
      "get /fixes": { path: "/fixes?state=requested&state=dry_run&recipe=gitignore-exists&limit=5" },
      "get /fixes/{id}": { path: "/fixes/1" },
      "get /fixes/{id}/diff": { path: "/fixes/1/diff" },
      "get /remediation": { path: "/remediation" },
      "post /remediation/pause": { path: "/remediation/pause", body: JSON.stringify({ reason: "A contract test." }) },
      "post /remediation/resume": { path: "/remediation/resume" },
      "post /remediation/recipes/{id}/resume": {
        path: "/remediation/recipes/gitignore-exists/resume",
        body: JSON.stringify({ reason: "A contract test." }),
      },
      "get /recipes/{id}/fixes": { path: "/recipes/gitignore-exists/fixes" },
      // A campaign on an installation that does not write: begun, and it opens nothing.
      "get /campaigns": { path: "/campaigns?state=active&state=paused&recipe=gitignore-exists" },
      "post /campaigns/coverage": {
        path: "/campaigns/coverage",
        body: JSON.stringify({ recipeId: "gitignore-exists", selector: { attributes: { topics: "backend" } } }),
      },
      "post /campaigns": {
        path: "/campaigns",
        body: JSON.stringify({
          recipeId: "gitignore-exists",
          name: "A contract test",
          selector: { exclude: [{ repo: "github:acme/none" }] },
          rate: 2,
        }),
      },
      "get /campaigns/{id}": { path: "/campaigns/1" },
      "post /campaigns/{id}/pause": { path: "/campaigns/1/pause", body: JSON.stringify({ reason: "A contract test." }) },
      "post /campaigns/{id}/resume": { path: "/campaigns/1/resume" },
      "post /campaigns/{id}/cancel": { path: "/campaigns/1/cancel" },
      "get /previews": { path: "/previews?recipe=gitignore-exists&limit=5" },
      "post /previews": {
        path: "/previews",
        body: JSON.stringify({ recipeId: "gitignore-exists", sample: 3, selector: { attributes: { org: "acme" } }, fixes: 1 }),
      },
      "get /previews/{id}": { path: "/previews/1" },
      "get /previews/{id}/results": { path: "/previews/1/results?status=pass&status=fail&change=newly_failing" },
      "get /status": { path: "/status" },
      "get /connections": { path: "/connections" },
      "get /repositories": { path: "/repositories?limit=3&inScope=true&topic=backend&attribute=org:acme" },
      "get /repositories/{id}": { path: `/repositories/${repositoryId}` },
      "get /repositories/{id}/results": { path: `/repositories/${repositoryId}/results?status=pass&status=fail&limit=4` },
      "get /repositories/{id}/results/{recipeId}/history": { path: `/repositories/${repositoryId}/results/codeowners-are-members/history` },
      "post /repositories/{id}/rescan": { path: `/repositories/${repositoryId}/rescan` },
      "get /recipes": { path: "/recipes" },
      "get /recipes/{id}": { path: "/recipes/has-readme" },
      "get /recipes/{id}/results": { path: "/recipes/has-readme/results?limit=5" },
      "post /recipes/{id}/run": { path: "/recipes/has-ci/run" },
      "get /catalog-versions": { path: "/catalog-versions" },
      "get /catalog-versions/{id}": { path: `/catalog-versions/${version}` },
      "get /runs": { path: "/runs?status=completed&limit=2" },
      "post /runs": { path: "/runs", body: JSON.stringify({ kind: "full" }) },
      "get /runs/{id}": { path: `/runs/${runId}` },
      "get /evaluations": { path: `/evaluations?runId=${runId}&limit=5` },
      "get /audit-log": { path: "/audit-log" },
      "get /policies": { path: "/policies" },
      "get /repositories/{id}/policies": { path: `/repositories/${repositoryId}/policies` },
      "get /exemptions": { path: "/exemptions?state=active&state=expiring" },
      "get /repositories/{id}/trend": { path: `/repositories/${repositoryId}/trend` },
      "get /rollups": { path: "/rollups?limit=5" },
      "get /rollups/{dimension}/trend": { path: "/rollups/organization/trend?value=acme" },
      "get /recipes/{id}/trend": { path: "/recipes/has-readme/trend" },
      "get /annotations": { path: "/annotations" },
      "get /movers": { path: "/movers?limit=3" },
      "get /attributes": { path: "/attributes" },
      "get /findings": { path: "/findings?severity=medium&severity=high&minAgeDays=0&attribute=org:acme&limit=5" },
      "get /findings/summary": { path: "/findings/summary?severity=medium&severity=high&attribute=org:acme" },
      "get /repositories/{id}/badge": { path: `/repositories/${repositoryId}/badge` },
      "get /tokens": { path: "/tokens" },
      "post /tokens": { path: "/tokens", body: JSON.stringify({ name: "contract", permissions: ["status:read"], expiresInDays: 1 }) },
      "post /tokens/{id}/revoke": { path: "/tokens/1/revoke" },
    };
    const document = openApiDocument() as { paths: Record<string, Record<string, { responses: Record<string, unknown> }>> };
    // The contract test covers the whole route table: a new endpoint without a sample fails here.
    expect(Object.keys(samples).sort()).toEqual(routes.map((route) => `${route.method} ${route.path}`).sort());

    for (const route of routes) {
      const sample = samples[`${route.method} ${route.path}`] as { path: string; body?: string };
      const init: RequestInit = { method: route.method.toUpperCase(), ...(sample.body ? { body: sample.body } : {}) };

      const anonymous = await fetch(`${server.url}/api/v1${sample.path}`, { method: init.method });
      expect(`${route.path}: ${anonymous.status}`).toBe(`${route.path}: 401`);
      const wrong = await fetch(`${server.url}/api/v1${sample.path}`, {
        method: init.method,
        headers: { authorization: "Bearer not-the-token-not-the-token" },
      });
      expect(wrong.status).toBe(401);

      const answer = await api(sample.path, init);
      expect(`${route.path}: ${answer.status}`).toBe(`${route.path}: ${route.status ?? 200}`);
      // The response is exactly what the schema describes: it parses, and nothing is left over.
      const parsed = route.response.safeParse(answer.body);
      expect(parsed.error?.issues ?? []).toEqual([]);
      expect(JSON.parse(JSON.stringify(parsed.data))).toEqual(answer.body);
      expect(document.paths[`/api/v1${route.path}`]?.[route.method]?.responses[String(route.status ?? 200)]).toBeDefined();
    }
    await finished(runId + 2);
    // The fix that was asked for ran its course: verified, shown, and — as asked — not delivered.
    const shown = (await api("/fixes/1")).body;
    expect(shown).toMatchObject({
      state: "dry_run",
      previewOnly: true,
      pullRequest: null,
      files: [{ path: ".gitignore", action: "create" }],
    });
    expect((await api("/fixes/1/diff")).body.diff).toContain("+++ b/.gitignore");
    expect(fake.git.writes).toEqual([]);
    expect((await api("/status")).body.lastFinishedRun.health.remediation).toMatchObject({ mode: "read-only" });
  }, 180_000);

  test("pages are cut where the caller asks and stitched back together by the cursor", async () => {
    const all = (await api("/repositories?limit=500")).body.items as Array<{ id: number }>;
    const seen: number[] = [];
    for (let cursor: string | null = "", pages = 0; cursor !== null && pages < 20; pages++) {
      const page: { body: { items: Array<{ id: number }>; nextCursor: string | null } } = await api(
        `/repositories?limit=7${cursor ? `&cursor=${cursor}` : ""}`,
      );
      seen.push(...page.body.items.map((item) => item.id));
      cursor = page.body.nextCursor;
    }
    expect(seen).toEqual(all.map((item) => item.id));
    expect((await api("/repositories?cursor=garbage")).status).toBe(400);
    expect((await api("/repositories?limit=0")).body.error).toMatchObject({ code: "invalid_request", details: [{ path: "limit" }] });
    expect((await api("/repositories?attribute=nocolon")).status).toBe(400);
    expect((await api("/repositories/999999")).body.error).toMatchObject({ code: "not_found" });
    expect((await api("/nothing-here")).status).toBe(404);
    expect((await api("/recipes/no-such-recipe/run", { method: "POST" })).status).toBe(404);
  });

  test("every action is in the audit log, under the name of the token that asked", async () => {
    const entries = (await api("/audit-log")).body.items as Array<{ actor: string; action: string; resourceType: string }>;
    expect(entries.map((entry) => `${entry.actor} ${entry.action} ${entry.resourceType}`).sort()).toEqual([
      "ci campaign.begin campaign",
      "ci campaign.cancel campaign",
      "ci campaign.pause campaign",
      "ci campaign.resume campaign",
      "ci fix.preview repository",
      "ci preview.begin preview",
      "ci remediation.pause installation",
      "ci remediation.recipe.resume recipe",
      "ci remediation.resume installation",
      "ci run.full run",
      "ci run.incremental run",
      "ci run.recipe recipe",
      "ci run.rescan repository",
      "ci token.created token",
      "ci token.revoked token",
    ]);
  });

  test("the history of a pair can be read back: when it changed, at which commit, in which run", async () => {
    const repository = ((await api("/repositories?q=service-00000")).body.items as Array<{ id: number }>)[0] as { id: number };
    const history = (await api(`/repositories/${repository.id}/results/codeowners-are-members/history`)).body.items as Array<{
      from: string | null;
      to: string;
      runId: number;
      headSha: string;
    }>;
    expect(history.map((item) => `${item.from} -> ${item.to}`)).toEqual(["pass -> fail", "null -> pass"]);
    expect(history.every((item) => /^[0-9a-f]{40}$/.test(item.headSha) && item.runId > 0)).toBe(true);
  });

  test("liveness and readiness answer without a token; the OpenAPI document is public", async () => {
    expect(await (await fetch(`${server.url}/healthz`)).json()).toEqual({ status: "ok" });
    expect(await (await fetch(`${server.url}/readyz`)).json()).toEqual({ status: "ok" });
    const document = (await (await fetch(`${server.url}/api/v1/openapi.json`)).json()) as { openapi: string; paths: object };
    expect(document.openapi).toBe("3.1.0");
    expect(Object.keys(document.paths).length).toBeGreaterThan(10);
  });

  test("the API stays quick while a full run is in progress", async () => {
    const before = (await finished()).id;
    await api("/runs", { method: "POST", body: JSON.stringify({ kind: "full" }) });
    const timings: number[] = [];
    let sawRunning = false;
    for (;;) {
      const started = performance.now();
      const status = await api("/status");
      await api("/repositories?limit=50");
      await api("/recipes/has-readme/results?limit=50");
      timings.push(performance.now() - started);
      if (status.body.currentRun !== null) sawRunning = true;
      else if ((status.body.lastFinishedRun as { id: number }).id > before) break;
    }
    timings.sort((a, b) => a - b);
    expect(sawRunning).toBe(true);
    // Three requests per sample; the bound is generous because the test machine is shared.
    expect(timings[Math.floor(timings.length * 0.95)] as number).toBeLessThan(1_000);
  }, 120_000);

  test("a variable whose setting has moved into the control repo is named once at start, with the field it became", () => {
    // The installation was started with LR_PROVIDER_POINTS_PER_MINUTE, and nothing had been read yet.
    const said = lines.filter((line) => line.level === "warn" && String(line.message).startsWith("LR_PROVIDER_POINTS_PER_MINUTE"));
    expect(said.map((line) => line.message)).toEqual([
      expect.stringMatching(
        /^LR_PROVIDER_POINTS_PER_MINUTE is set\. This setting is now connections\[\]\.pacePerMinute in the control repo/,
      ),
    ]);
  });

  test("neither the database nor the logs hold a token or a key", async () => {
    const tables = await sql<{
      table_name: string;
    }>`select table_name from information_schema.tables where table_schema = 'public'`.execute(database.db);
    let dump = "";
    for (const { table_name } of tables.rows) {
      const rows = await sql<{ row: string }>`select row_to_json(t)::text as row from ${sql.table(table_name)} t`.execute(database.db);
      dump += rows.rows.map((row) => row.row).join("\n");
    }
    const logText = lines.map((line) => JSON.stringify(line)).join("\n");
    const secrets = [API_TOKEN, ...fake.tokens.keys(), keys.privateKey.split("\n")[2] as string];
    expect(fake.tokens.size).toBeGreaterThan(25);
    for (const secret of secrets) {
      expect(dump.includes(secret)).toBe(false);
      expect(logText.includes(secret)).toBe(false);
    }
    expect(dump.length).toBeGreaterThan(10_000);
  }, 60_000);
});
