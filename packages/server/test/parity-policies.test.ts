import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { calendarDay } from "@lanterna-rubra/core";
import { FakeGitHub, generateEstate } from "@lanterna-rubra/provider-github/fake";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { silentLogger } from "../src/log.ts";
import { type RunningServer, startServer } from "../src/main.ts";
import { readSettings } from "../src/settings.ts";
import { configYaml, writeControlRepo } from "../src/testing.ts";
import { API_TOKEN, TEST_ISOLATION, until } from "./support.ts";
import { DEPENDS_ON_TEST_RECIPES, installTestRecipes, NAMES_TEST_RECIPES } from "./test-recipes.ts";

// Responses are checked by the assertions, not by the compiler.
type Json = any;

const LR = join(import.meta.dir, "../../cli/src/bin.ts");

const HAS_README = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: has-readme, version: 1.0.0, title: Has a README, description: README., severity: medium }
spec:
  check:
    fileExists: README.md
  failureMessage: There is no README.md
`;
const README_SHORT = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: readme-short, version: 1.0.0, title: README has no forbidden word, description: README., severity: critical }
spec:
  dependsOn: [has-readme]
  params:
    pattern: { type: string, default: "never-in-a-readme" }
  check:
    fileNotMatches: { path: README.md, pattern: "{{params.pattern}}" }
  failureMessage: README.md contains a word it should not
`;

const policy = (name: string, priority: number, spec: string) =>
  `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata: { name: ${name}, priority: ${priority} }\nspec:\n${spec}\n`;
const inDays = (days: number) => calendarDay(new Date(Date.now() + days * 86_400_000), "UTC");

/**
 * Exit condition Z4: with policies and exemptions in the control repo, what `lr run --repo <url>`
 * says about a repository is what the server stored for it — which recipes apply, what each
 * evaluated to and what counts, how each is enforced and weighed, and the score and grade.
 */
describe("the command line and the server agree, with policies", () => {
  let fake: FakeGitHub;
  let database: TestDatabase;
  let server: RunningServer;
  let workDir: string;
  let control: string;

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

  beforeAll(async () => {
    fake = new FakeGitHub({ owner: "acme" }).start();
    fake.members = ["alice", "bob"];
    fake.teams = { platform: ["alice"] };
    generateEstate(fake, 8);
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
      files: { "README.md": "# a rather long introduction, with the word draft in it\n", ".gitignore": "x\n" },
    });
    fake.addRepository({ name: "bare", files: { "notes.txt": "nothing a recipe looks for" } });
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml(
        `scoring:\n  weights: { critical: 20, high: 6, medium: 3, low: 1 }\n  grades: { A: 95, B: 80, C: 55, D: 30 }\n${NAMES_TEST_RECIPES}`,
      ),
      "package.json": DEPENDS_ON_TEST_RECIPES,
      "recipes/has-readme.yml": HAS_README,
      "recipes/readme-short.yml": README_SHORT,
      "policies/all.yml":
        policy(
          "baseline",
          0,
          `  recipes:
    - { id: readme-short, enforcement: advisory }
    - { id: standard-catalog.license-exists, enforcement: enforced }
    - { id: standard-catalog.gitignore-exists, enforcement: enforced }
    - { id: standard-catalog.codeowners-exists, enforcement: enforced }
    - { id: standard-catalog.codeowners-syntax-valid, enforcement: advisory }
    - { id: standard-catalog.default-branch-protected, enforcement: enforced }
    - { id: standard-catalog.repo-has-description, enforcement: enforced, weight: 4 }`,
        ) +
        "---\n" +
        policy(
          "public",
          5,
          `  selector: { attributes: { visibility: public } }
  recipes:
    - { id: standard-catalog.license-exists, enforcement: enforced, weight: 9 }
    - { id: standard-catalog.security-policy-exists, enforcement: advisory }`,
        ) +
        "---\n" +
        policy(
          "tier-1",
          10,
          `  selector: { attributes: { tier: "1" } }
  recipes:
    - { id: readme-short, enforcement: enforced, params: { pattern: draft } }
    - { id: standard-catalog.gitignore-exists, enforcement: off }
    - { id: standard-catalog.default-branch-requires-review, enforcement: enforced }`,
        ),
      "exemptions/all.yml": `apiVersion: lanterna-rubra/v1
kind: Exemption
metadata: { name: wordy-owners }
spec:
  recipe: standard-catalog.codeowners-exists
  repos: ["github:acme/wordy", "github:acme/tid*"]
  reason: Owners are being agreed.
  expires: ${inDays(30)}
---
apiVersion: lanterna-rubra/v1
kind: Exemption
metadata: { name: gone }
spec:
  recipe: standard-catalog.license-exists
  repos: { attributes: { tier: "1" } }
  reason: Was excused once.
  expires: ${inDays(-3)}
---
apiVersion: lanterna-rubra/v1
kind: Exemption
spec:
  recipe: standard-catalog.repo-has-description
  repos: { attributes: { visibility: private } }
  reason: Internal repositories are found by name.
  permanent: true
`,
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
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
    await fake?.stop();
    await database?.close();
    for (const dir of [workDir, control]) if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("Z4: the same recipes, statuses, enforcement, weights, exemptions and score", async () => {
    const run = await until(async () => {
      const status = await api("/status");
      return status.currentRun === null && status.lastFinishedRun !== null ? status.lastFinishedRun : undefined;
    });
    expect(run).toMatchObject({ status: "completed" });
    expect(run.health.errors).toEqual({});
    const repositories = (await api("/repositories?limit=500&inScope=true")).items as Json[];
    expect(repositories.length).toBe(11);

    const env = { GITHUB_TOKEN: "fake-personal-token", LR_GITHUB_API_URL: fake.url };
    const seen = { statuses: new Set<string>(), enforcement: new Set<string>(), policies: new Set<string>(), grades: new Set<string>() };
    let compared = 0;
    let exempt = 0;
    let rescued = 0;
    for (const repository of repositories) {
      const stored = (await api(`/repositories/${repository.id}/results?limit=500`)).items as Json[];
      const local = await lr(["run", "--repo", repository.url, "--control-repo", control, "--format", "json"], env);
      const report = JSON.parse(local.stdout);
      expect(report.skipped, repository.name).toEqual([]);
      expect(report.policyIssues.filter((issue: Json) => issue.severity === "error")).toEqual([]);

      const shape = (item: Json, exemption: string | null) => ({
        status: item.status,
        rawStatus: item.rawStatus,
        enforcement: item.enforcement,
        weight: item.weight,
        policy: item.policy,
        exemption,
        message: item.message ?? null,
      });
      const fromServer = Object.fromEntries(stored.map((item) => [item.recipeId, shape(item, item.exemptionId)]));
      const fromCli = Object.fromEntries(report.results.map((item: Json) => [item.recipeId, shape(item, item.exemption?.id ?? null)]));
      // The keys are the recipes that apply: neither side evaluates one the other does not.
      expect(fromCli, repository.name).toEqual(fromServer);

      const score = repository.score;
      expect(score, repository.name).not.toBeNull();
      expect(report.policies, repository.name).toEqual(score.policies);
      const { policies: _policies, computedAt: _computedAt, ...numbers } = score;
      expect(report.score, repository.name).toEqual(numbers);

      // The exit code is about what counts: an enforced failure, not an advisory or an exempted one.
      expect(local.code, repository.name).toBe(stored.some((item) => item.status === "fail" && item.enforcement === "enforced") ? 1 : 0);

      compared += stored.length;
      for (const item of stored) {
        seen.statuses.add(item.status);
        seen.enforcement.add(String(item.enforcement));
        if (item.policy) seen.policies.add(item.policy);
        if (item.status === "exempt") exempt++;
        if (item.status === "exempt" && item.rawStatus === "pass") rescued++;
      }
      seen.grades.add(String(score.grade));
    }
    // The comparison covered what it is about: every way a recipe is applied, every policy,
    // exemptions over failing and over passing results, and more than one grade.
    expect(compared).toBeGreaterThan(11 * 5);
    expect([...seen.statuses].sort()).toEqual(["blocked", "exempt", "fail", "pass"]);
    expect([...seen.enforcement].sort()).toEqual(["advisory", "enforced", "null"]);
    expect([...seen.policies].sort()).toEqual(["baseline", "public", "tier-1"]);
    expect(exempt).toBeGreaterThan(2);
    expect(rescued).toBeGreaterThan(0);
    expect(seen.grades.size).toBeGreaterThan(1);

    // Three repositories, by hand.
    const one = async (name: string) => {
      const repository = repositories.find((candidate) => candidate.name === name);
      const results = (await api(`/repositories/${repository.id}/results?limit=500`)).items as Json[];
      return {
        policies: repository.score.policies,
        results: Object.fromEntries(results.map((item) => [item.recipeId, [item.status, item.enforcement, item.weight, item.policy]])),
        score: repository.score,
      };
    };
    const wordy = await one("wordy");
    expect(wordy.policies).toEqual(["baseline", "public", "tier-1"]);
    expect(wordy.results).toMatchObject({
      "has-readme": ["pass", null, null, null],
      "readme-short": ["fail", "enforced", 20, "tier-1"],
      "standard-catalog.license-exists": ["fail", "enforced", 9, "public"],
      "standard-catalog.codeowners-exists": ["exempt", "enforced", 6, "baseline"],
      "standard-catalog.security-policy-exists": ["fail", "advisory", 3, "public"],
      "standard-catalog.repo-has-description": ["fail", "enforced", 4, "baseline"],
    });
    expect(wordy.results["standard-catalog.gitignore-exists"]).toBeUndefined();
    // A failing critical recipe: whatever the number, no better than C — and here it is F anyway.
    expect(wordy.score).toMatchObject({ criticalFailures: 1, capped: false, grade: "F" });

    const tidy = await one("tidy");
    expect(tidy.results).toMatchObject({
      "readme-short": ["pass", "enforced", 20, "tier-1"],
      "standard-catalog.codeowners-exists": ["exempt", "enforced", 6, "baseline"],
      "standard-catalog.repo-has-description": ["exempt", "enforced", 4, "baseline"],
      "standard-catalog.default-branch-requires-review": ["pass", "enforced", 6, "tier-1"],
    });
    expect(tidy.score).toMatchObject({ score: 100, grade: "A", failedWeight: 0 });

    // The same through `lr server results`: scores, and marks on what does not count.
    const shown = await lr(["server", "results", "acme/wordy"], { LR_SERVER_URL: server.url, LR_API_TOKEN: API_TOKEN });
    expect(shown.stdout).toContain("policies: baseline, public, tier-1");
    expect(shown.stdout).toMatch(/FAIL\s+standard-catalog\.security-policy-exists\s+since \d{4}-\d\d-\d\d {2}\(advisory\)/);
    expect(shown.stdout).toMatch(/pass\s+has-readme\s+since \d{4}-\d\d-\d\d {2}\(no policy applies it\)/);
    expect(shown.stdout).toMatch(
      /exempt\s+standard-catalog\.codeowners-exists[^\n]*\n\s+exemption wordy-owners; the recipe itself still fails/,
    );
    expect(shown.stdout).toMatch(/Score: [\d.]+ — grade F/);
    expect(shown.code).toBe(1);
    const calm = await lr(["server", "results", "acme/tidy"], { LR_SERVER_URL: server.url, LR_API_TOKEN: API_TOKEN });
    expect(calm.stdout).toContain("Score: 100 — grade A");
    expect(calm.stdout).toContain("2 exempt");
    expect(calm.code).toBe(0);
  }, 240_000);
});
