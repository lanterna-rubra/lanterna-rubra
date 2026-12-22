import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FakeGitHub, generateEstate } from "@lanterna-rubra/provider-github/fake";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { silentLogger } from "../src/log.ts";
import { type RunningServer, startServer } from "../src/main.ts";
import { readSettings } from "../src/settings.ts";
import { configYaml, writeControlRepo } from "../src/testing.ts";
import { API_TOKEN, TEST_ISOLATION, until } from "./support.ts";
import { appliesTestRecipes, DEPENDS_ON_TEST_RECIPES, installTestRecipes, NAMES_TEST_RECIPES } from "./test-recipes.ts";

// Responses are checked by the assertions, not by the compiler.
type Json = any;

// The command line is used the way a person uses it: as a program, not as a library.
const LR = join(import.meta.dir, "../../cli/src/bin.ts");

const CODE_RECIPE = `export default {
  id: "small-readme",
  version: "1.0.0",
  title: "README is not a novel",
  description: "The README stays under a size.",
  severity: "low",
  inputs: ["content", "settings"],
  dependsOn: ["has-readme"],
  async check(ctx) {
    const text = await ctx.files.read("README.md");
    const limit = (await ctx.settings.get()).visibility === "public" ? 10 : 40;
    return text.length <= limit
      ? { status: "pass" }
      : { status: "fail", message: "README.md has " + text.length + " characters; the limit is " + limit, evidence: [{ path: "README.md", detail: text.length + " characters" }] };
  },
};
`;
const YAML_RECIPE = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: has-readme, version: 1.0.0, title: Has a README, description: README., severity: medium }
spec:
  check:
    fileExists: README.md
  failureMessage: There is no README.md
`;
const TIER_RECIPE = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: tier-one-is-private, version: 1.0.0, title: Tier one is private, description: Tier one repositories are private., severity: high }
spec:
  appliesTo:
    attributes: { tier: "1" }
  check:
    setting: { path: visibility, equals: private }
  failureMessage: A tier one repository must be private
`;

/**
 * Exit condition Y8: what a developer sees with \`lr run --repo <url>\` is what the server
 * recorded for the same repository at the same commit — same statuses, messages and evidence.
 */
describe("the command line and the server agree", () => {
  let fake: FakeGitHub;
  let database: TestDatabase;
  let server: RunningServer;
  let workDir: string;
  let control: string;
  let cliEnv: Record<string, string>;

  const api = async (path: string) =>
    (await (await fetch(`${server.url}/api/v1${path}`, { headers: { authorization: `Bearer ${API_TOKEN}` } })).json()) as Json;
  const lr = async (args: string[], env: Record<string, string>) => {
    const child = Bun.spawn([process.execPath, LR, ...args], {
      cwd: workDir,
      env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, stdout, stderr };
  };
  const idle = () =>
    until(async () => {
      const status = await api("/status");
      return status.currentRun === null && status.lastFinishedRun !== null ? status.lastFinishedRun : undefined;
    });

  beforeAll(async () => {
    fake = new FakeGitHub({ owner: "acme" }).start();
    fake.members = ["alice", "bob"];
    fake.teams = { platform: ["alice"] };
    generateEstate(fake, 10);
    fake.addRepository({
      name: "tidy",
      description: "Tidy",
      files: { "README.md": "# tidy", LICENSE: "MIT", ".gitignore": "x\n", ".github/CODEOWNERS": "* @alice @acme/platform\n" },
      protection: { requiredApprovals: 2 },
      properties: { tier: "1" },
    });
    fake.addRepository({
      name: "wordy",
      visibility: "PUBLIC",
      properties: { tier: "1" },
      defaultBranch: "trunk",
      files: { "README.md": "# a rather long introduction\n", CODEOWNERS: "* @mallory\nbroken line without owner\n" },
    });
    fake.addRepository({ name: "hollow", empty: true });
    fake.addRepository({ name: "stale", pushedAt: "2022-01-01T00:00:00Z", files: { "docs/readme.txt": "lower case, wrong place" } });
    // The organization's three recipes, and a package of fourteen: recipes that read settings,
    // the organization and the clock, which the command line and the server must agree on too.
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml(NAMES_TEST_RECIPES),
      "package.json": DEPENDS_ON_TEST_RECIPES,
      "policies/all.yml": appliesTestRecipes(["has-readme", "tier-one-is-private", "small-readme"]),
      "recipes/has-readme.yml": YAML_RECIPE,
      "recipes/tier-one-is-private.yml": TIER_RECIPE,
      "recipes/small-readme.ts": CODE_RECIPE,
    });
    await installTestRecipes(control);
    database = await testDatabase({ migrate: false, poolSize: 5 });
    workDir = await mkdtemp(join(tmpdir(), "lr-parity-"));
    const settings = readSettings("all", {
      LR_DATABASE_URL: database.url,
      LR_CONTROL_REPO: control,
      LR_GITHUB_TOKEN: "fake-personal-token",
      LR_GITHUB_API_URL: fake.url,
      LR_API_TOKENS: `dev:${API_TOKEN}`,
      LR_PORT: "0",
      LR_HOST: "127.0.0.1",
      LR_WORK_DIR: workDir,
      LR_ISOLATION: TEST_ISOLATION,
    });
    server = await startServer(settings, {
      pointsPerMinute: 0,
      log: silentLogger,
      scheduler: { tickMs: 50, pollMs: 25 },
      worker: { pollMs: 25 },
    });
    cliEnv = { GITHUB_TOKEN: "fake-personal-token", LR_GITHUB_API_URL: fake.url };
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
    await fake?.stop();
    await database?.close();
    for (const dir of [workDir, control]) if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("for every repository and every recipe: same status, message, evidence and reason", async () => {
    const run = await idle();
    expect(run).toMatchObject({ status: "completed" });
    expect(run.health.errors).toEqual({});
    // The server does not evaluate an empty repository; the 13 others are compared.
    expect(((await api("/repositories?inScope=false")).items as Json[]).map((item) => [item.name, item.excludedReason])).toEqual([
      ["hollow", "empty"],
    ]);
    const repositories = (await api("/repositories?limit=500&inScope=true")).items as Array<{
      id: number;
      name: string;
      fullName: string;
      url: string;
      headSha: string | null;
    }>;
    expect(repositories.length).toBe(13);

    const seen = new Set<string>();
    let compared = 0;
    for (const repository of repositories) {
      const stored = (await api(`/repositories/${repository.id}/results?limit=500`)).items as Json[];
      const local = await lr(["run", "--repo", repository.url, "--control-repo", control, "--format", "json"], cliEnv);
      expect(local.stderr, repository.name).toBe("");
      const report = JSON.parse(local.stdout);
      expect(report.skipped, repository.name).toEqual([]);
      expect(report.repository.headSha ?? null).toBe(repository.headSha);

      const shape = (item: Json) => ({
        status: item.status,
        message: item.message ?? null,
        evidence: item.evidence,
        blockedBy: item.blockedBy?.length ? item.blockedBy : null,
        error: item.error?.kind ?? null,
      });
      const fromServer = Object.fromEntries(stored.map((item) => [item.recipeId, shape(item)]));
      const fromCli = Object.fromEntries(report.results.map((item: Json) => [item.recipeId, shape(item)]));
      expect(fromCli, repository.name).toEqual(fromServer);
      compared += stored.length;
      for (const item of stored) seen.add(item.status);
      // The exit code says the same as the stored results do.
      expect(local.code, repository.name).toBe(stored.some((item) => item.status === "fail") ? 1 : 0);
    }
    // The comparison covered something: every recipe everywhere, and every status but error and exempt.
    expect(compared).toBe(13 * 17);
    expect([...seen].sort()).toEqual(["blocked", "fail", "not_applicable", "pass"]);
  }, 180_000);

  test("lr server shows the installation, a repository's results, and starts runs", async () => {
    const serverEnv = { LR_SERVER_URL: server.url, LR_API_TOKEN: API_TOKEN };
    const status = await lr(["server", "status"], serverEnv);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("repositories: 13 in scope of 14 (1 empty)");
    expect(status.stdout).toContain("No run in progress.");
    expect(status.stdout).toMatch(/run 1 {2}full, completed, started by startup/);

    const results = await lr(["server", "results", "acme/wordy"], serverEnv);
    expect(results.code).toBe(1);
    expect(results.stdout).toMatch(/FAIL\s+small-readme/);
    expect(results.stdout).toContain("README.md has 29 characters; the limit is 10");
    expect(results.stdout).toMatch(/FAIL\s+tier-one-is-private/);
    const failing = JSON.parse((await lr(["server", "results", "wordy", "--status", "fail", "--format", "json"], serverEnv)).stdout);
    expect(failing.repository.fullName).toBe("acme/wordy");
    expect(failing.results.every((item: Json) => item.status === "fail")).toBe(true);

    // A push fixes the README; a rescan of that one repository picks it up.
    fake.push("wordy", { "README.md": "# wordy\n" });
    const rescan = await lr(["server", "rescan", "acme/wordy", "--wait"], serverEnv);
    expect(rescan.code).toBe(0);
    expect(rescan.stdout).toMatch(/run 2 {2}rescan, completed, started by api/);
    expect(rescan.stdout).toContain("repositories: 1 evaluated");
    expect((await lr(["server", "results", "acme/wordy", "--status", "pass"], serverEnv)).stdout).toMatch(/pass\s+small-readme/);

    const again = await lr(["server", "run", "--wait", "--format", "json"], serverEnv);
    expect(JSON.parse(again.stdout).run).toMatchObject({
      id: 3,
      kind: "incremental",
      status: "completed",
      health: { pairs: { stale: 0 } },
    });

    for (const [args, env, message, code] of [
      [["server", "status"], {}, "Which server?", 3],
      [["server", "status"], { LR_SERVER_URL: server.url }, "Set LR_API_TOKEN", 3],
      [["server", "status"], { ...serverEnv, LR_API_TOKEN: "wrong-token-wrong-token" }, "The server answered 401", 2],
      [["server", "results", "acme/nope"], serverEnv, 'No repository named "acme/nope" is in the inventory.', 2],
      [["server", "rescan"], serverEnv, "needs one repository", 3],
      [["server", "status", "--server", "http://127.0.0.1:9"], serverEnv, "could not be reached", 2],
    ] as Array<[string[], Record<string, string>, string, number]>) {
      const result = await lr(args, env);
      expect(result.stderr, args.join(" ")).toContain(message);
      expect(result.code, args.join(" ")).toBe(code);
    }
  }, 120_000);
});
