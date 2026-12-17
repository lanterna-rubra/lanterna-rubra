/**
 * Policies, exemptions, findings, scores and snapshots through whole runs (M2 Z1, Z2, Z3, Z5, Z6),
 * over the in-memory provider. The tests of this file build on one another: each run starts
 * from what the one before left.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { type AccessPolicy, calendarDay, daysBetween, MemoryProvider, PERMISSIONS } from "@lanterna-rubra/core";
import { createCampaign, createFixAttempt, createPreview, listCampaigns, liveAttempt, movers, statusAt } from "@lanterna-rubra/store";

import { createApp } from "../src/api/app.ts";
import { openApiDocument } from "../src/api/openapi.ts";
import { routes } from "../src/api/routes.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";

const recipe = (id: string, severity: string, spec: string, metadata = "") => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ${id}
  version: 1.0.0
  title: ${id}
  description: ${id}.
  severity: ${severity}
${metadata}spec:
${spec}
`;
const policy = (name: string, priority: number, body: string) =>
  `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: ${name}\n  priority: ${priority}\nspec:\n${body}\n`;
const exemption = (name: string, spec: string) =>
  `apiVersion: lanterna-rubra/v1\nkind: Exemption\nmetadata:\n  name: ${name}\nspec:\n${spec}\n`;

const BASELINE = (ci: string) =>
  policy("baseline", 0, `  recipes:\n    - { id: has-license, enforcement: enforced }\n    - { id: has-ci, enforcement: ${ci} }`);
const TIER1 = (title: string, weight = "") =>
  policy(
    "tier-1",
    10,
    `  selector:\n    attributes: { tier: "1" }\n  recipes:\n    - { id: readme-titled, enforcement: enforced, params: { title: '${title}' }${weight} }`,
  );

const SEVERITY: Record<string, string> = { "has-license": "critical", "has-readme": "medium", "readme-titled": "high", "has-ci": "low" };

describe("policies, exemptions and scores through whole runs", () => {
  let provider: MemoryProvider;
  let control: string;
  let installation: TestInstallation;
  let clock = new Date();
  const day = (offset = 0) => calendarDay(new Date(clock.getTime() + offset * 86_400_000));
  const later = (days: number) => {
    clock = new Date(clock.getTime() + days * 86_400_000);
  };

  const pairs = async () =>
    Object.fromEntries(
      (
        await installation.db
          .selectFrom("result_state")
          .innerJoin("repository", "repository.id", "result_state.repository_id")
          .select(["repository.name", "recipe_id", "raw_status", "effective_status", "enforcement", "weight", "policy", "exemption_id"])
          .execute()
      ).map((row) => [
        `${row.name}/${row.recipe_id}`,
        [
          row.raw_status === row.effective_status ? row.raw_status : `${row.raw_status}→${row.effective_status}`,
          row.enforcement,
          row.weight,
          row.policy,
        ].join(" "),
      ]),
    );
  const evaluated = async (runId: number) =>
    (
      await installation.db
        .selectFrom("evaluation")
        .innerJoin("repository", "repository.id", "evaluation.repository_id")
        .select(["repository.name", "evaluation.recipe_id"])
        .where("run_id", "=", runId)
        .orderBy("repository.name")
        .orderBy("evaluation.recipe_id")
        .execute()
    ).map((row) => `${row.name}/${row.recipe_id}`);
  const scores = async () =>
    Object.fromEntries(
      (
        await installation.db
          .selectFrom("repository_score")
          .innerJoin("repository", "repository.id", "repository_score.repository_id")
          .select(["repository.name", "score", "grade", "capped"])
          .execute()
      ).map((row) => [
        row.name,
        row.score === null ? "unscored" : `${Math.round(row.score * 10) / 10} ${row.grade}${row.capped ? " capped" : ""}`,
      ]),
    );
  const findings = async () =>
    (
      await installation.db
        .selectFrom("finding")
        .innerJoin("repository", "repository.id", "finding.repository_id")
        .select(["repository.name", "recipe_id", "enforcement", "regression", "close_reason"])
        .orderBy("finding.id")
        .execute()
    ).map((row) => `${row.name}/${row.recipe_id} ${row.enforcement} ${row.close_reason ?? "open"}${row.regression ? " regression" : ""}`);
  const repositoryId = async (name: string) =>
    (await installation.db.selectFrom("repository").select("id").where("name", "=", name).executeTakeFirstOrThrow()).id;
  const annotations = async (onDay: string) =>
    (
      await installation.db.selectFrom("annotation").select(["kind", "subject", "detail"]).where("day", "=", onDay).orderBy("id").execute()
    ).map((row) => [row.kind, row.subject, row.detail] as const);

  /** Z3: the score of every repository, computed here from the stored results and nothing else. */
  const reference = async () => {
    const rows = await installation.db
      .selectFrom("result_state")
      .innerJoin("repository", "repository.id", "result_state.repository_id")
      .select(["repository.name", "recipe_id", "effective_status", "enforcement", "weight"])
      .where("repository.in_scope", "=", true)
      .execute();
    const names = (await installation.db.selectFrom("repository").select("name").where("in_scope", "=", true).execute()).map(
      (row) => row.name,
    );
    const out: Record<string, string> = {};
    for (const name of names) {
      let passed = 0;
      let failed = 0;
      let critical = false;
      for (const row of rows.filter((item) => item.name === name && item.enforcement === "enforced")) {
        if (row.effective_status === "pass") passed += row.weight as number;
        if (row.effective_status === "fail") {
          failed += row.weight as number;
          if (SEVERITY[row.recipe_id] === "critical") critical = true;
        }
      }
      if (passed + failed === 0) {
        out[name] = "unscored";
        continue;
      }
      const score = (100 * passed) / (passed + failed);
      const grade = score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";
      const capped = critical && (grade === "A" || grade === "B");
      out[name] = `${Math.round(score * 10) / 10} ${capped ? "C capped" : grade}`;
    }
    return out;
  };

  beforeAll(async () => {
    provider = new MemoryProvider("acme", {
      repositories: [
        { name: "api", files: { "README.md": "# api\n", LICENSE: "MIT" }, properties: { tier: "1" } },
        { name: "web", files: { "index.html": "<html>", ".github/workflows/ci.yml": "on: push" }, properties: { tier: "2" } },
        { name: "docs", files: { "README.md": "docs\n", LICENSE: "MIT", ".github/workflows/ci.yml": "on: push" }, visibility: "public" },
      ],
    });
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\nrollups:\n  dimensions: [tier]\n"),
      "recipes/has-license.yml": recipe("has-license", "critical", "  check:\n    fileExists: LICENSE"),
      "recipes/has-readme.yml": recipe("has-readme", "medium", "  check:\n    fileExists: README.md"),
      "recipes/has-ci.yml": recipe("has-ci", "low", "  check:\n    fileExists: '.github/workflows/*.yml'"),
      "recipes/readme-titled.yml": recipe(
        "readme-titled",
        "high",
        "  dependsOn: [has-readme]\n  params:\n    title: { type: string, default: '^# ' }\n  check:\n    fileMatches: { path: README.md, pattern: '{{params.title}}' }",
      ),
      "policies/baseline.yml": BASELINE("advisory"),
      "policies/tier-1.yml": TIER1("^# "),
    });
    installation = await testInstallation({
      control,
      kit: providerKit({ main: provider }),
      scheduler: { now: () => clock },
      worker: { now: () => clock },
    });
  }, 120_000);
  afterAll(async () => {
    await installation.close();
    await rm(control, { recursive: true, force: true });
  });

  test("Z1: only what the matching policies apply is evaluated, with the winning entry's enforcement and weight", async () => {
    const run = await installation.run();
    expect(run.status).toBe("completed");
    expect(await pairs()).toEqual({
      "api/has-ci": "fail advisory 1 baseline",
      "api/has-license": "pass enforced 10 baseline",
      // Evaluated because readme-titled depends on it; no policy applies it, so it counts nowhere.
      "api/has-readme": "pass   ",
      "api/readme-titled": "pass enforced 5 tier-1",
      "docs/has-ci": "pass advisory 1 baseline",
      "docs/has-license": "pass enforced 10 baseline",
      "web/has-ci": "pass advisory 1 baseline",
      "web/has-license": "fail enforced 10 baseline",
    });
    expect((run.health as { pairs: unknown }).pairs).toEqual({ total: 8, stale: 8, carriedForward: 0, retired: 0 });
    expect(await scores()).toEqual({ api: "100 A", docs: "100 A", web: "0 F" });
    expect(await scores()).toEqual(await reference());
    // An enforced and an advisory failure, each with one open finding.
    expect(await findings()).toEqual(["api/has-ci advisory open", "web/has-license enforced open"]);
    expect(
      (
        await installation.db
          .selectFrom("repository_score")
          .select("policies")
          .where("repository_id", "=", await repositoryId("api"))
          .executeTakeFirstOrThrow()
      ).policies,
    ).toEqual(["baseline", "tier-1"]);
  });

  test("Z1: changing a parameter re-evaluates that recipe where the policy matches, and nothing else", async () => {
    await updateControlRepo(control, { "policies/tier-1.yml": TIER1("^# API") });
    const run = await installation.run();
    expect((run.health as { pairs: { stale: number } }).pairs.stale).toBe(1);
    // The recipe, with what it depends on; no other repository and no other recipe.
    expect(await evaluated(run.id)).toEqual(["api/has-readme", "api/readme-titled"]);
    expect((await pairs())["api/readme-titled"]).toBe("fail enforced 5 tier-1");
    expect(await scores()).toEqual({ api: "66.7 C", docs: "100 A", web: "0 F" });
    expect(await scores()).toEqual(await reference());
    expect(await annotations(day())).toContainEqual(["policy_changed", "tier-1", { parameters: ["readme-titled"] }]);
  });

  test("Z1: changing enforcement or weight evaluates nothing and changes scores", async () => {
    await updateControlRepo(control, {
      "policies/baseline.yml": BASELINE("enforced"),
      "policies/tier-1.yml": TIER1("^# API", ", weight: 30"),
    });
    const run = await installation.run();
    expect(run.status).toBe("completed");
    expect(await evaluated(run.id)).toEqual([]);
    expect((run.health as { pairs: unknown }).pairs).toEqual({ total: 8, stale: 0, carriedForward: 8, retired: 0 });
    expect(await pairs()).toMatchObject({
      "api/has-ci": "fail enforced 1 baseline",
      "api/readme-titled": "fail enforced 30 tier-1",
      "web/has-ci": "pass enforced 1 baseline",
    });
    // api: 10 passed of 10 + 1 + 30. web: 1 of 11. docs: all 11.
    expect(await scores()).toEqual({ api: "24.4 F", docs: "100 A", web: "9.1 F" });
    expect(await scores()).toEqual(await reference());
    // The finding that was advisory is the same finding, now enforced.
    expect(await findings()).toEqual(["api/has-ci enforced open", "web/has-license enforced open", "api/readme-titled enforced open"]);
    expect(await annotations(day())).toContainEqual([
      "policy_changed",
      "baseline",
      { promoted: [{ recipe: "has-ci", from: "advisory", to: "enforced" }] },
    ]);
    expect(await annotations(day())).toContainEqual([
      "policy_changed",
      "tier-1",
      { weights: [{ recipe: "readme-titled", from: null, to: 30 }] },
    ]);
    // Z13: the change is in the audit log, attributed to what brought it.
    const audited = await installation.db
      .selectFrom("audit_log")
      .select(["actor", "action", "resource_id"])
      .where("action", "like", "catalog.%")
      .execute();
    expect(audited).toContainEqual({ actor: "control-repo", action: "catalog.policy_changed", resource_id: "baseline" });
  });

  test("Z1: a repository that a policy stops matching loses those recipes, and their history is kept", async () => {
    const before = new Date(clock.getTime() + 1);
    later(1 / 86_400);
    provider.update("api", { properties: { tier: "2" } });
    const run = await installation.run();
    expect(run.status).toBe("completed");
    expect(Object.keys(await pairs()).filter((key) => key.startsWith("api/"))).toEqual(["api/has-ci", "api/has-license"]);
    expect((run.health as { pairs: { retired: number } }).pairs.retired).toBe(2);
    const api = await repositoryId("api");
    const history = await installation.db
      .selectFrom("result_transition")
      .select(["recipe_id", "from_status", "to_status", "cause"])
      .where("repository_id", "=", api)
      .where("to_status", "=", "retired")
      .orderBy("recipe_id")
      .execute();
    expect(history).toEqual([
      { recipe_id: "has-readme", from_status: "pass", to_status: "retired", cause: "retired" },
      { recipe_id: "readme-titled", from_status: "fail", to_status: "retired", cause: "retired" },
    ]);
    // What it was before is still answerable.
    expect(await statusAt(installation.db, api, "readme-titled", before)).toBe("fail");
    expect(await findings()).toContain("api/readme-titled enforced not_applied");
    expect(await scores()).toEqual(await reference());
    expect((await scores()).api).toBe("90.9 C capped".replace("C capped", "A"));
  });

  test("Z2: an exemption makes the pair exempt without evaluating, keeps the raw status evaluated, and ends on its date", async () => {
    await updateControlRepo(control, {
      "exemptions/web.yml": exemption(
        "web-license",
        `  recipe: has-license\n  repos: ['github:acme/web']\n  reason: Licensed upstream.\n  ticket: PLAT-7\n  expires: ${day(2)}`,
      ),
    });
    const begun = await installation.run();
    expect(await evaluated(begun.id)).toEqual([]);
    expect((await pairs())["web/has-license"]).toBe("fail→exempt enforced 10 baseline");
    expect((await scores()).web).toBe("100 A");
    expect(await scores()).toEqual(await reference());
    expect(await findings()).toContain("web/has-license enforced exempted");
    const web = await repositoryId("web");
    const transitions = () =>
      installation.db
        .selectFrom("result_transition")
        .select(["from_status", "to_status", "cause"])
        .where("repository_id", "=", web)
        .where("recipe_id", "=", "has-license")
        .orderBy("id")
        .execute();
    expect(await transitions()).toEqual([
      { from_status: null, to_status: "fail", cause: null },
      { from_status: "fail", to_status: "exempt", cause: "exemption" },
    ]);
    expect(await annotations(day())).toContainEqual([
      "exemption_begun",
      "web-license",
      { recipe: "has-license", repos: ["github:acme/web"], reason: "Licensed upstream.", expires: day(2), ticket: "PLAT-7" },
    ]);
    const stored = await installation.db.selectFrom("exemption").selectAll().where("id", "=", "web-license").executeTakeFirstOrThrow();
    expect(stored).toMatchObject({
      recipe_id: "has-license",
      reason: "Licensed upstream.",
      expires: day(2),
      removed_at: null,
      first_catalog_version_id: begun.catalog_version_id,
    });

    // The repository changes: the recipe is evaluated as always, and what it finds is kept under the exemption.
    provider.push("web", { "main.js": "1" });
    const pushed = await installation.run();
    expect(await evaluated(pushed.id)).toEqual(["web/has-ci", "web/has-license"]);
    expect((await pairs())["web/has-license"]).toBe("fail→exempt enforced 10 baseline");
    expect((await transitions()).length).toBe(2);

    // Editing the reason keeps the identity and where it first appeared.
    await updateControlRepo(control, {
      "exemptions/web.yml": exemption(
        "web-license",
        `  recipe: has-license\n  repos: ['github:acme/web']\n  reason: Licensed upstream; see the vendor's page.\n  expires: ${day(2)}`,
      ),
    });
    await installation.run();
    expect(
      await installation.db
        .selectFrom("exemption")
        .select(["reason", "first_catalog_version_id"])
        .where("id", "=", "web-license")
        .executeTakeFirstOrThrow(),
    ).toEqual({
      reason: "Licensed upstream; see the vendor's page.",
      first_catalog_version_id: begun.catalog_version_id as number,
    });

    // Three days on, the date has passed. Nothing is evaluated; the pair fails again.
    const expires = day(2);
    later(3);
    const expired = await installation.run();
    expect(expired.status).toBe("completed");
    expect(await evaluated(expired.id)).toEqual([]);
    expect((await pairs())["web/has-license"]).toBe("fail enforced 10 baseline");
    expect((await transitions()).at(-1)).toEqual({ from_status: "exempt", to_status: "fail", cause: "exemption_ended" });
    expect((await scores()).web).toBe("9.1 F");
    // The failure is a finding again, and not a regression: it was never fixed.
    expect((await findings()).filter((line) => line.startsWith("web/has-license"))).toEqual([
      "web/has-license enforced exempted",
      "web/has-license enforced open",
    ]);
    expect(
      (
        await installation.db
          .selectFrom("annotation")
          .select(["kind", "day"])
          .where("subject", "=", "web-license")
          .where("kind", "=", "exemption_expired")
          .execute()
      )[0]?.day,
    ).toBe(calendarDay(new Date(new Date(`${expires}T00:00:00Z`).getTime() + 86_400_000)));
  });

  test("Z2: an exemption without a reason, or longer than allowed, fails the catalog build and changes nothing", async () => {
    const before = await pairs();
    await updateControlRepo(control, {
      "exemptions/bad.yml": exemption("no-reason", `  recipe: has-ci\n  repos: ['github:acme/api']\n  expires: ${day(10)}`),
    });
    const unreasoned = await installation.run();
    expect(unreasoned.status).toBe("failed");
    expect(unreasoned.error).toContain("exemptions/bad.yml:6 spec.reason");

    await updateControlRepo(control, {
      "exemptions/bad.yml": exemption(
        "too-long",
        `  recipe: has-ci\n  repos: ['github:acme/api']\n  reason: For a year.\n  expires: ${day(365)}`,
      ),
    });
    const long = await installation.run();
    expect(long.status).toBe("failed");
    expect(long.error).toContain("the longest allowed is 180 days");
    expect(await pairs()).toEqual(before);
    await updateControlRepo(control, { "exemptions/bad.yml": null, "exemptions/web.yml": null });
  });

  test("Z6: a failure that is fixed closes its finding, and one that returns is a regression", async () => {
    provider.push("web", { LICENSE: "MIT" });
    later(1);
    const fixed = await installation.run();
    expect(fixed.status).toBe("completed");
    expect((await findings()).filter((line) => line.startsWith("web/has-license")).at(-1)).toBe("web/has-license enforced fixed");
    // The exemption file is gone with this version.
    expect(
      (
        await installation.db
          .selectFrom("exemption")
          .select("removed_catalog_version_id")
          .where("id", "=", "web-license")
          .executeTakeFirstOrThrow()
      ).removed_catalog_version_id,
    ).toBe(fixed.catalog_version_id);
    expect(await annotations(day())).toContainEqual(["exemption_ended", "web-license", expect.objectContaining({ recipe: "has-license" })]);

    provider.push("web", { LICENSE: null });
    later(1);
    await installation.run();
    expect((await findings()).filter((line) => line.startsWith("web/has-license")).at(-1)).toBe("web/has-license enforced open regression");
    expect(await scores()).toEqual(await reference());

    // A repository that leaves the scope has no score and no open finding.
    provider.update("web", { archived: true });
    later(1);
    const archived = await installation.run();
    expect(archived.status).toBe("completed");
    expect(Object.keys(await scores()).sort()).toEqual(["api", "docs"]);
    expect((await findings()).filter((line) => line.startsWith("web/")).every((line) => !line.includes(" open"))).toBe(true);
    expect((await findings()).at(-1)).toBe("web/has-license enforced out_of_scope regression");
  });

  test("Z5: every completed run leaves the day's snapshot of repositories, roll-ups and recipes", async () => {
    const days = (
      await installation.db.selectFrom("rollup_daily").select("day").where("dimension", "=", "all").orderBy("day").execute()
    ).map((row) => row.day);
    // One per day that had a completed run, however many runs it had.
    expect(days).toEqual([day(-6), day(-3), day(-2), day(-1), day()]);

    const rollups = Object.fromEntries(
      (await installation.db.selectFrom("rollup_daily").selectAll().where("day", "=", day(-1)).execute()).map((row) => [
        `${row.dimension}=${row.value}`,
        `${row.repositories} repos, ${row.unscored} unscored, ${row.score === null ? "none" : Math.round(row.score * 10) / 10}, open ${row.metrics.open}`,
      ]),
    );
    expect(rollups).toEqual({
      "all=all": "3 repos, 0 unscored, 66.7, open 2",
      "connection=main": "3 repos, 0 unscored, 66.7, open 2",
      "organization=acme": "3 repos, 0 unscored, 66.7, open 2",
      "visibility=private": "2 repos, 0 unscored, 50, open 2",
      "visibility=public": "1 repos, 0 unscored, 100, open 0",
      "tier=2": "2 repos, 0 unscored, 50, open 2",
    });
    const recipes = Object.fromEntries(
      (await installation.db.selectFrom("recipe_daily").selectAll().where("day", "=", day(-1)).execute()).map((row) => [
        row.recipe_id,
        `${row.enforced.pass}/${row.enforced.pass + row.enforced.fail} ${row.compliance === null ? "none" : Math.round(row.compliance * 100)}% regressions ${row.metrics.regressions}`,
      ]),
    );
    expect(recipes).toEqual({ "has-ci": "2/3 67% regressions 0", "has-license": "2/3 67% regressions 1" });

    // The day the license came back: one finding fixed, and how long it had been open.
    const fixedDay = await installation.db
      .selectFrom("rollup_daily")
      .select("metrics")
      .where("day", "=", day(-2))
      .where("dimension", "=", "all")
      .executeTakeFirstOrThrow();
    expect(fixedDay.metrics).toMatchObject({ fixed: 1, open: 1 });
    expect(fixedDay.metrics.resolveSeconds).toBeGreaterThan(0);

    // Movers, from snapshots alone.
    const moved = await movers(installation.db, day(-2), day(-1));
    expect(moved.fallers.map((mover) => [mover.fullName, Math.round(mover.from), Math.round(mover.to)])).toEqual([["acme/web", 100, 9]]);
    expect(moved.risers).toEqual([]);
  });
  // What the API says about all of the above. Every answer is checked against the schema of its
  // operation, with items in it: an empty list would prove nothing about the shape of an item.
  describe("the API", () => {
    const TOKEN = "governance-test-token-0123456789";
    const call = async (path: string, headers: Record<string, string> = {}) => {
      const app = createApp({ db: installation.db, log: installation.log, api: { tokens: [{ name: "test", token: TOKEN }] } });
      const response = await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } });
      return { response, status: response.status };
    };
    const get = async <T = { items: Array<Record<string, unknown>>; nextCursor: string | null }>(
      template: string,
      path: string,
    ): Promise<T> => {
      const { response, status } = await call(path);
      const body = await response.json();
      expect(`${path}: ${status}`).toBe(`${path}: 200`);
      const route = routes.find((candidate) => `${candidate.method} ${candidate.path}` === `get ${template}`);
      const parsed = route?.response.safeParse(body);
      expect(parsed?.error?.issues ?? []).toEqual([]);
      expect(JSON.parse(JSON.stringify(parsed?.data))).toEqual(body);
      return body as T;
    };

    test("policies, and what they resolve to for one repository", async () => {
      const policies = await get("/policies", "/policies");
      expect(policies.items.map((item) => [item.name, item.priority, item.implicit])).toEqual([
        ["baseline", 0, false],
        ["tier-1", 10, false],
      ]);
      const docs = await repositoryId("docs");
      const resolved = await get<{ matched: string[]; applied: Array<Record<string, unknown>>; implied: string[] }>(
        "/repositories/{id}/policies",
        `/repositories/${docs}/policies`,
      );
      expect(resolved.matched).toEqual(["baseline"]);
      expect(resolved.applied.map((item) => [item.recipeId, item.enforcement, item.weight, item.policy])).toEqual([
        ["has-ci", "enforced", 1, "baseline"],
        ["has-license", "enforced", 10, "baseline"],
      ]);
      // A repository of tier 1 would get readme-titled, and has-readme with it.
      provider.update("docs", { properties: { tier: "1" } });
      later(1);
      await installation.run();
      const tiered = await get<{ matched: string[]; applied: Array<Record<string, unknown>>; implied: string[] }>(
        "/repositories/{id}/policies",
        `/repositories/${docs}/policies`,
      );
      expect(tiered.matched).toEqual(["baseline", "tier-1"]);
      expect(tiered.applied.find((item) => item.recipeId === "readme-titled")).toMatchObject({
        weight: 30,
        policy: "tier-1",
        params: { title: "^# API" },
      });
      expect(tiered.implied).toEqual(["has-readme"]);
    });

    test("results carry what the policies make of them, and can be filtered by it", async () => {
      const docs = await repositoryId("docs");
      const all = await get("/repositories/{id}/results", `/repositories/${docs}/results`);
      expect(all.items.map((item) => [item.recipeId, item.status, item.enforcement, item.weight, item.policy])).toEqual([
        ["has-ci", "pass", "enforced", 1, "baseline"],
        ["has-license", "pass", "enforced", 10, "baseline"],
        ["has-readme", "pass", null, null, null],
        ["readme-titled", "fail", "enforced", 30, "tier-1"],
      ]);
      const only = async (query: string) =>
        (await get("/repositories/{id}/results", `/repositories/${docs}/results?${query}`)).items.map((item) => item.recipeId);
      expect(await only("enforcement=none")).toEqual(["has-readme"]);
      expect(await only("policy=tier-1")).toEqual(["readme-titled"]);
      expect(await only("rawStatus=fail&enforcement=enforced")).toEqual(["readme-titled"]);
      expect(await only("enforcement=none&enforcement=enforced&status=pass")).toEqual(["has-ci", "has-license", "has-readme"]);
      const failing = await get("/recipes/{id}/results", "/recipes/has-license/results?status=pass&enforcement=enforced");
      expect(failing.items.map((item) => item.repository).sort()).toEqual(["acme/api", "acme/docs"]);
      // The history of a retired pair ends with its retirement.
      const api = await repositoryId("api");
      const history = await get("/repositories/{id}/results/{recipeId}/history", `/repositories/${api}/results/readme-titled/history`);
      expect(history.items.map((item) => [item.to, item.cause])[0]).toEqual(["retired", "retired"]);
    });

    test("repositories carry their score, and are ranked by it", async () => {
      const ranked = await get("/repositories", "/repositories?inScope=true&sort=score");
      expect(
        ranked.items.map((item) => [
          item.name,
          Math.round((item.score as { score: number }).score),
          (item.score as { grade: string }).grade,
        ]),
      ).toEqual([
        ["docs", 27, "F"],
        ["api", 91, "A"],
      ]);
      expect((await get("/repositories", "/repositories?inScope=true&sort=-score")).items.map((item) => item.name)).toEqual([
        "api",
        "docs",
      ]);
      // A repository that is not evaluated has no score, and comes last in either order.
      const everything = await get("/repositories", "/repositories?sort=score&limit=2");
      expect(everything.nextCursor).not.toBeNull();
      const rest = await get("/repositories", `/repositories?sort=score&limit=2&cursor=${everything.nextCursor}`);
      expect([...everything.items, ...rest.items].map((item) => [item.name, item.score === null])).toEqual([
        ["docs", false],
        ["api", false],
        ["web", true],
      ]);
      expect((await get("/repositories", "/repositories?grade=A")).items.map((item) => item.name)).toEqual(["api"]);
      expect((await get("/repositories", "/repositories?policy=tier-1")).items.map((item) => item.name)).toEqual(["docs"]);
      const detail = await get<{ score: { policies: string[]; enforced: Record<string, number> } }>(
        "/repositories/{id}",
        `/repositories/${await repositoryId("docs")}`,
      );
      expect(detail.score).toMatchObject({ policies: ["baseline", "tier-1"], enforced: { pass: 2, fail: 1 } });
    });

    test("trends, roll-ups, annotations and movers come from the snapshots", async () => {
      const trend = await get("/repositories/{id}/trend", `/repositories/${await repositoryId("docs")}/trend`);
      expect(trend.items.map((item) => [item.day, Math.round(item.score as number)])).toEqual([
        [day(-7), 100],
        [day(-4), 100],
        [day(-3), 100],
        [day(-2), 100],
        [day(-1), 100],
        [day(), 27],
      ]);
      expect(
        (await get("/repositories/{id}/trend", `/repositories/${await repositoryId("docs")}/trend?from=${day(-2)}&to=${day(-1)}`)).items
          .length,
      ).toBe(2);
      const today = await get("/rollups", "/rollups");
      expect(today.items.map((item) => `${item.dimension}=${item.value}`).sort()).toEqual(
        ["all=all", "connection=main", "organization=acme", "tier=1", "tier=2", "visibility=private", "visibility=public"].sort(),
      );
      expect((await get("/rollups", "/rollups?dimension=tier")).items.map((item) => [item.value, item.repositories])).toEqual([
        ["1", 1],
        ["2", 1],
      ]);
      const estate = await get("/rollups/{dimension}/trend", "/rollups/all/trend?value=all");
      expect(estate.items.length).toBe(6);
      expect(estate.items.at(-1)).toMatchObject({ repositories: 2, unscored: 0, grades: { A: 1, F: 1 } });
      const recipe = await get("/recipes/{id}/trend", "/recipes/has-license/trend");
      expect(recipe.items.at(-1)).toMatchObject({ recipeId: "has-license", compliance: 1, enforced: { pass: 2, fail: 0 } });

      const noted = await get("/annotations", "/annotations?limit=500");
      expect(new Set(noted.items.map((item) => item.kind))).toEqual(
        new Set(
          ["policy_changed", "exemption_begun", "exemption_extended", "exemption_ended", "exemption_expired"].filter(
            (kind) => kind !== "exemption_extended",
          ),
        ),
      );
      const moved = await get<{ from: string; to: string; fallers: Array<{ repository: string }>; risers: unknown[] }>(
        "/movers",
        "/movers",
      );
      // Seven days back there is no snapshot of its own: the nearest earlier day is compared.
      expect(moved).toMatchObject({ from: day(-7), to: day(), fallers: [{ repository: "acme/docs" }] });
      expect((await call("/repositories/1/trend?from=2027-02-30")).status).toBe(400);
      expect((await call(`/repositories/1/trend?from=${day()}&to=${day(-1)}`)).status).toBe(400);
    });

    test("findings are listed across the estate, and exemptions with what they cover", async () => {
      const open = await get("/findings", "/findings");
      expect(open.items.map((item) => [item.repository, item.recipeId, item.severity, item.enforcement, item.closeReason])).toEqual([
        ["acme/api", "has-ci", "low", "enforced", null],
        ["acme/docs", "readme-titled", "high", "enforced", null],
      ]);
      expect(open.items[1]?.message).toContain("README.md");
      const count = async (query: string) => (await get("/findings", `/findings?${query}`)).items.length;
      expect(await count("state=all")).toBe(6);
      expect(await count("state=closed&regression=true")).toBe(1);
      expect(await count("severity=high&severity=critical")).toBe(1);
      expect(await count("recipe=has-ci")).toBe(1);
      expect(await count("attribute=tier:1")).toBe(1);
      // Age is measured against the database's clock, which this test does not move.
      expect(await count("minAgeDays=0&maxAgeDays=1000")).toBe(2);
      expect(await count("minAgeDays=1000")).toBe(0);
      expect(await count(`repositoryId=${await repositoryId("web")}&state=all`)).toBe(3);
      // Pages are stitched by the cursor, oldest first.
      const first = await get("/findings", "/findings?state=all&limit=4");
      const second = await get("/findings", `/findings?state=all&limit=4&cursor=${first.nextCursor}`);
      expect([first, second].map((page) => [page.items.length, page.nextCursor === null])).toEqual([
        [4, false],
        [2, true],
      ]);
      expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(6);

      // The same filters, counted: what an overview shows without reading the list.
      type Summary = {
        total: number;
        regressions: number;
        bySeverity: Record<string, number>;
        byEnforcement: Record<string, number>;
        oldestDays: number | null;
      };
      expect(await get<Summary>("/findings/summary", "/findings/summary")).toEqual({
        total: 2,
        regressions: 0,
        bySeverity: { critical: 0, high: 1, medium: 0, low: 1 },
        byEnforcement: { enforced: 2, advisory: 0 },
        oldestDays: 0,
      });
      const all = await get<Summary>("/findings/summary", "/findings/summary?state=all");
      expect([all.total, all.regressions]).toEqual([6, 1]);
      expect(Object.values(all.bySeverity).reduce((sum, value) => sum + value, 0)).toBe(6);
      expect((await get<Summary>("/findings/summary", "/findings/summary?attribute=tier:1")).total).toBe(1);
      // Filtered by severity, alone and together with an attribute: the same figures, narrowed.
      expect(await get<Summary>("/findings/summary", "/findings/summary?severity=high")).toMatchObject({
        total: 1,
        bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
      });
      const narrowed = await get<Summary>("/findings/summary", "/findings/summary?severity=high&severity=low&attribute=tier:1");
      expect(narrowed.total).toBe(1);
      expect(
        (
          await get<Summary>(
            "/findings/summary",
            "/findings/summary?state=all&severity=low&severity=high&severity=critical&severity=medium",
          )
        ).total,
      ).toBe(6);
      expect(await get<Summary>("/findings/summary", "/findings/summary?minAgeDays=1000")).toMatchObject({ total: 0, oldestDays: null });
      // The list of recipes carries each one's latest figures, so that "what fails most" is one request.
      const recipes = await get<{
        items: Array<{ id: string; latest: { day: string; compliance: number | null; enforced: Record<string, number> } | null }>;
      }>("/recipes", "/recipes");
      const latest = Object.fromEntries(recipes.items.map((item) => [item.id, item.latest]));
      const trend = await get<{ items: Array<{ day: string; compliance: number | null; enforced: Record<string, number> }> }>(
        "/recipes/{id}/trend",
        "/recipes/has-ci/trend",
      );
      expect(latest["has-ci"]).toMatchObject({ day: trend.items.at(-1)?.day, compliance: trend.items.at(-1)?.compliance });
      expect(latest["has-ci"]?.enforced).toEqual(trend.items.at(-1)?.enforced as Record<string, number>);

      await updateControlRepo(control, {
        "exemptions/docs.yml": exemption(
          "docs-title",
          `  recipe: readme-titled\n  repos:\n    attributes: { tier: "1" }\n  reason: A new README is on its way.\n  expires: ${day(5)}`,
        ),
      });
      await installation.run();
      const register = await get("/exemptions", "/exemptions");
      expect(register.items.map((item) => [item.id, item.state, item.daysLeft, item.covered])).toEqual([
        // Days left are counted from the real today; this test's clock is a week ahead of it.
        ["docs-title", "expiring", daysBetween(calendarDay(new Date()), day(5)), { results: 1, passing: 0, failing: 1 }],
        ["web-license", "removed", expect.any(Number), { results: 0, passing: 0, failing: 0 }],
      ]);
      expect((await get("/exemptions", "/exemptions?state=expiring&state=active")).items.length).toBe(1);
      expect((await get("/exemptions", "/exemptions?recipe=has-license")).items.length).toBe(1);
      expect(
        (await get("/repositories/{id}/results", `/repositories/${await repositoryId("docs")}/results?exemption=docs-title`)).items.length,
      ).toBe(1);
      const names = await get("/attributes", "/attributes");
      expect(names.items.find((item) => item.name === "tier")).toEqual({
        name: "tier",
        values: [
          { value: "1", repositories: 1 },
          { value: "2", repositories: 1 },
        ],
      });
    });

    test("every list is also a CSV table, by the same operation", async () => {
      const { response } = await call("/findings?state=all&limit=2&format=csv");
      expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(response.headers.get("x-next-cursor")).toBeTruthy();
      const lines = (await response.text()).trimEnd().split("\r\n");
      expect(lines[0]).toBe(
        "id,repositoryId,repository,recipeId,title,severity,enforcement,regression,openedAt,closedAt,closeReason,ageDays,message,fixAvailable,fix,declinedUntil,fixedByPullRequest",
      );
      expect(lines.length).toBe(3);
      // Asked for through the Accept header; nested values are JSON, quoted as CSV wants.
      const accepted = await call("/rollups?dimension=all", { accept: "text/csv" });
      const [header, row] = (await accepted.response.text()).trimEnd().split("\r\n");
      expect(header).toBe("day,dimension,value,score,repositories,unscored,grades,metrics");
      expect(row).toContain(",all,all,");
      expect(row).toMatch(/,"\{""A"":\d/);
      // Something that is not a list stays JSON.
      expect((await call("/movers?format=csv")).response.headers.get("content-type")).toContain("application/json");
    });

    test("Z10: owners appear in the API once a resolver supplies them, and not before", async () => {
      const docs = await repositoryId("docs");
      expect((await get<{ owners: unknown[] }>("/repositories/{id}", `/repositories/${docs}`)).owners).toEqual([]);
      installation.deps.ownership = {
        resolve: (repository) =>
          repository.name === "docs"
            ? [
                { kind: "team", id: "docs-guild", name: "Docs guild" },
                { kind: "user", id: "dana" },
              ]
            : [],
      };
      const run = await installation.run();
      // Owners are not something a recipe sees: nothing is evaluated because of them.
      expect(await evaluated(run.id)).toEqual([]);
      expect((await get<{ owners: unknown[] }>("/repositories/{id}", `/repositories/${docs}`)).owners).toEqual([
        { kind: "team", id: "docs-guild", name: "Docs guild" },
        { kind: "user", id: "dana" },
      ]);
      expect((await get("/repositories", "/repositories?q=api")).items[0]?.owners).toEqual([]);
    });
    // ---- Who may see what ------------------------------------------------------------------

    /** One request for every operation of the API, against what this file has built. */
    const everyOperation = async (docs: number) => {
      const version = (await installation.db.selectFrom("catalog_version").select("id").orderBy("id", "desc").executeTakeFirstOrThrow()).id;
      const run = (
        await installation.db
          .selectFrom("run")
          .select("id")
          .where("status", "=", "completed")
          .orderBy("id", "desc")
          .executeTakeFirstOrThrow()
      ).id;
      // A fix to read, in a repository other than the one a test hides.
      const other = await repositoryId("api");
      const fix =
        (await liveAttempt(installation.db, other, "has-ci")) ??
        (await createFixAttempt(installation.db, {
          repositoryId: other,
          recipeId: "has-ci",
          connectionId: "main",
          requestedBy: "test",
          origin: "person",
        }));
      // A campaign to read.
      const campaign =
        (await listCampaigns(installation.db))[0] ?? (await createCampaign(installation.db, { recipeId: "has-ci", rate: 1, by: "test" }));
      // And a preview.
      const preview =
        (await installation.db.selectFrom("preview").selectAll().executeTakeFirst()) ??
        (await createPreview(installation.db, { recipeId: "has-ci", ref: "", requestedBy: "test", options: {} }));
      const samples: Record<string, string> = {
        "post /remediation/recipes/{id}/resume": "/remediation/recipes/has-ci/resume",
        "get /recipes/{id}/fixes": "/recipes/has-license/fixes",
        "get /campaigns": "/campaigns",
        "post /campaigns/coverage": "/campaigns/coverage",
        "post /campaigns": "/campaigns",
        "get /campaigns/{id}": `/campaigns/${campaign.id}`,
        "post /campaigns/{id}/pause": `/campaigns/${campaign.id}/pause`,
        "post /campaigns/{id}/resume": `/campaigns/${campaign.id}/resume`,
        "post /campaigns/{id}/cancel": `/campaigns/${campaign.id}/cancel`,
        "get /previews": "/previews",
        "post /previews": "/previews",
        "get /previews/{id}": `/previews/${preview.id}`,
        "get /previews/{id}/results": `/previews/${preview.id}/results`,
        "post /repositories/{id}/recipes/{recipeId}/fix": `/repositories/${docs}/recipes/has-license/fix`,
        "get /repositories/{id}/recipes/{recipeId}/fix": `/repositories/${docs}/recipes/has-license/fix`,
        "get /fixes": "/fixes?limit=500",
        "get /fixes/{id}": `/fixes/${fix.id}`,
        "get /fixes/{id}/diff": `/fixes/${fix.id}/diff`,
        "get /remediation": "/remediation",
        "post /remediation/pause": "/remediation/pause",
        "post /remediation/resume": "/remediation/resume",
        "get /status": "/status",
        "get /connections": "/connections",
        "get /repositories": "/repositories?limit=500",
        "get /repositories/{id}": `/repositories/${docs}`,
        "get /repositories/{id}/results": `/repositories/${docs}/results`,
        "get /repositories/{id}/results/{recipeId}/history": `/repositories/${docs}/results/has-license/history`,
        "post /repositories/{id}/rescan": `/repositories/${docs}/rescan`,
        "get /recipes": "/recipes",
        "get /recipes/{id}": "/recipes/has-license",
        "get /recipes/{id}/results": "/recipes/has-license/results",
        "post /recipes/{id}/run": "/recipes/has-ci/run",
        "get /catalog-versions": "/catalog-versions",
        "get /catalog-versions/{id}": `/catalog-versions/${version}`,
        "get /runs": "/runs?limit=500",
        "post /runs": "/runs",
        "get /runs/{id}": `/runs/${run}`,
        "get /evaluations": "/evaluations?limit=500",
        "get /audit-log": "/audit-log?limit=500",
        "get /policies": "/policies",
        "get /repositories/{id}/policies": `/repositories/${docs}/policies`,
        "get /exemptions": "/exemptions",
        "get /repositories/{id}/trend": `/repositories/${docs}/trend`,
        "get /rollups": "/rollups",
        "get /rollups/{dimension}/trend": "/rollups/all/trend?value=all",
        "get /recipes/{id}/trend": "/recipes/has-license/trend",
        "get /annotations": "/annotations",
        "get /movers": "/movers",
        "get /attributes": "/attributes",
        "get /findings": "/findings?state=all&limit=500",
        "get /findings/summary": "/findings/summary?state=all",
        "get /repositories/{id}/badge": `/repositories/${docs}/badge`,
        "get /tokens": "/tokens",
        "post /tokens": "/tokens",
        "post /tokens/{id}/revoke": "/tokens/1/revoke",
      };
      // A new operation without a sample fails here, and so cannot go unasked.
      expect(Object.keys(samples).sort()).toEqual(routes.map((candidate) => `${candidate.method} ${candidate.path}`).sort());
      return routes.map((candidate) => ({ route: candidate, path: samples[`${candidate.method} ${candidate.path}`] as string }));
    };
    const as = (tokens: Array<{ name: string; token: string; permissions?: string[] }>, policy?: AccessPolicy) => {
      const app = createApp({ db: installation.db, log: installation.log, api: { tokens, ...(policy ? { policy } : {}) } });
      return async (token: string, method: string, path: string) => {
        const response = await app.request(`/api/v1${path}`, {
          method: method.toUpperCase(),
          headers: { authorization: `Bearer ${token}` },
        });
        return { status: response.status, body: (await response.json()) as unknown };
      };
    };
    const count = async (table: "run" | "audit_log") =>
      Number((await installation.db.selectFrom(table).select(installation.db.fn.countAll().as("n")).executeTakeFirstOrThrow()).n);

    test("AUT5: every operation asks the policy, by its permission, before anything happens", async () => {
      const docs = await repositoryId("docs");
      const operations = await everyOperation(docs);
      const asked: Array<[string, string, string | undefined]> = [];
      const call = as([{ name: "t", token: TOKEN }], {
        can: (_subject, action, resource) => {
          asked.push([action, resource.type, resource.id]);
          return false;
        },
      });
      const before = [await count("run"), await count("audit_log")];
      for (const { route, path } of operations) {
        asked.length = 0;
        const answer = await call(TOKEN, route.method, path);
        // Refused, and for the reason the operation itself declares.
        expect(`${route.method} ${route.path}: ${answer.status}`).toBe(`${route.method} ${route.path}: 403`);
        expect(answer.body).toEqual({ error: { code: "forbidden", message: `Not permitted: ${route.permission}` } });
        expect(asked).toEqual([[route.permission, route.resource, undefined]]);
        expect(Object.keys(PERMISSIONS)).toContain(route.permission);
      }
      // No handler ran: nothing was started, nothing was written.
      expect([await count("run"), await count("audit_log")]).toEqual(before);

      // The permissions are part of the contract: each operation names its own.
      const document = openApiDocument() as {
        "x-permissions": Record<string, string>;
        paths: Record<string, Record<string, Record<string, unknown>>>;
      };
      expect(document["x-permissions"]).toEqual(PERMISSIONS);
      for (const { route } of operations)
        expect(document.paths[`/api/v1${route.path}`]?.[route.method]?.["x-permission"]).toBe(route.permission);
    });

    test("AUT4: a token does what it was given to do, and no more", async () => {
      const READER = "reader-token-0123456789abcdef";
      const call = as([
        { name: "ci", token: TOKEN },
        { name: "reader", token: READER, permissions: ["results:read", "inventory:read"] },
      ]);
      const docs = await repositoryId("docs");
      const expected = (permission: string) => (["results:read", "inventory:read"].includes(permission) ? 200 : 403);
      for (const { route, path } of await everyOperation(docs)) {
        if (route.method !== "get") continue;
        expect(`${route.path}: ${(await call(READER, "get", path)).status}`).toBe(`${route.path}: ${expected(route.permission)}`);
      }
      expect((await call(READER, "post", `/repositories/${docs}/rescan`)).status).toBe(403);
      // A token configured without permissions may do everything, as before.
      expect((await call(TOKEN, "get", "/audit-log")).status).toBe(200);
    });

    test("Z9: a repository denied to one subject is absent from every list and not found everywhere, for that subject only", async () => {
      const DANA = "dana-token-0123456789abcdef";
      const docs = await repositoryId("docs");
      // The whole of it: one rule, in the policy, and nothing changed anywhere else.
      const policy: AccessPolicy = {
        can: (subject, _action, resource) => !(subject.id === "dana" && resource.type === "repository" && resource.id === String(docs)),
      };
      const call = as(
        [
          { name: "omar", token: TOKEN },
          { name: "dana", token: DANA },
        ],
        policy,
      );
      const open = as([{ name: "omar", token: TOKEN }]);

      // Something to hide in every kind of list: its score drops tonight, which makes it a mover,
      // and someone asks for a rescan of it, which puts it in the operational lists.
      later(1);
      provider.push("docs", { LICENSE: null });
      expect((await installation.run()).status).toBe("completed");
      const rescan = await call(TOKEN, "post", `/repositories/${docs}/rescan`);
      expect(rescan.status).toBe(202);
      const rescanRun = (rescan.body as { id: number }).id;

      const mentions = (value: unknown): number => {
        if (Array.isArray(value)) return value.reduce<number>((total, item) => total + mentions(item), 0);
        if (value === null || typeof value !== "object") return 0;
        const item = value as Record<string, unknown>;
        const self =
          item.repositoryId === docs ||
          item.fullName === "acme/docs" ||
          item.repository === "acme/docs" ||
          (item.resourceType === "repository" && item.resourceId === String(docs));
        return (self ? 1 : 0) + Object.values(item).reduce<number>((total, inner) => total + mentions(inner), 0);
      };

      const seenByOmar: Record<string, number> = {};
      for (const { route, path } of await everyOperation(docs)) {
        if (route.method !== "get") continue;
        const forDana = await call(DANA, "get", path);
        const forOmar = await call(TOKEN, "get", path);
        const label = `${route.path}`;
        // The other subject sees exactly what there is.
        expect(forOmar.status, label).toBe(200);
        expect(forOmar.body, label).toEqual((await open(TOKEN, "get", path)).body);
        if (route.resource === "repository" && route.path.includes("{id}")) {
          // Asked about by name: as if it did not exist — the answer an id that was never issued gets.
          expect(`${label}: ${forDana.status}`).toBe(`${label}: 404`);
          expect((forDana.body as { error: { code: string } }).error.code).toBe("not_found");
          continue;
        }
        expect(`${label}: ${forDana.status}`).toBe(`${label}: 200`);
        expect(`${label}: ${mentions(forDana.body)}`).toBe(`${label}: 0`);
        // Not a trace of its name either, wherever a field might carry it.
        expect(JSON.stringify(forDana.body).includes('"acme/docs"'), label).toBe(false);
        seenByOmar[route.path] = mentions(forOmar.body);
      }
      // It was there to be hidden: these lists do name the repository, for the one who may see it.
      for (const path of ["/repositories", "/recipes/{id}/results", "/evaluations", "/audit-log", "/runs", "/findings", "/movers"]) {
        expect(`${path}: ${(seenByOmar[path] ?? 0) > 0}`).toBe(`${path}: true`);
      }
      // A fix of that repository: in no list of hers, and not found by its number.
      const hidden = await createFixAttempt(installation.db, {
        repositoryId: docs,
        recipeId: "has-license",
        connectionId: "main",
        requestedBy: "test",
        origin: "person",
      });
      const listOf = async (token: string) =>
        ((await call(token, "get", "/fixes?limit=500")).body as { items: Array<{ id: number }> }).items;
      expect((await listOf(TOKEN)).map((item) => item.id)).toContain(hidden.id);
      expect((await listOf(DANA)).map((item) => item.id)).not.toContain(hidden.id);
      for (const path of [`/fixes/${hidden.id}`, `/fixes/${hidden.id}/diff`]) {
        expect((await call(TOKEN, "get", path)).status).toBe(200);
        expect((await call(DANA, "get", path)).status).toBe(404);
      }
      // The run that rescans it, and every action on it.
      expect((await call(DANA, "get", `/runs/${rescanRun}`)).status).toBe(404);
      expect((await call(TOKEN, "get", `/runs/${rescanRun}`)).status).toBe(200);
      expect((await call(DANA, "post", `/repositories/${docs}/rescan`)).status).toBe(404);
      // What is not about one repository is still hers: the other repository, the catalog, a run of everything.
      const api = await repositoryId("api");
      expect((await call(DANA, "get", `/repositories/${api}/results`)).status).toBe(200);
      const listed = (await call(DANA, "get", "/repositories?limit=500")).body as { items: Array<{ name: string }> };
      expect(listed.items.map((item) => item.name).sort()).toEqual(["api", "web"]);
    });
  });

  test("EXM2: an exemption in effect that matches no repository is a warning of the run, and stops nothing", async () => {
    const spec = (repos: string, expires = day(10)) => `  recipe: has-ci\n  repos: ${repos}\n  reason: For a while.\n  expires: ${expires}`;
    const inScope = await installation.db.selectFrom("repository").select("name").where("in_scope", "=", true).orderBy("id").execute();
    const real = (inScope[0] as { name: string }).name;
    await updateControlRepo(control, {
      // A misspelt name, a pattern and a selector that find nothing; and two that do find a repository.
      "exemptions/typo.yml": exemption("typo", spec("['github:acme/wbe']")),
      "exemptions/pattern.yml": exemption("pattern", spec("['github:acme/none-*']")),
      "exemptions/nobody.yml": exemption("nobody", spec('{ attributes: { tier: "9" } }')),
      "exemptions/named.yml": exemption("named", spec(`['github:ACME/${real.toUpperCase()}']`)),
      "exemptions/globbed.yml": exemption("globbed", spec(`['github:acme/${real.slice(0, 1)}*']`)),
    });
    const run = await installation.run();
    expect(run.status).toBe("completed");
    const detail = run.stages.resolve?.detail as { warnings: string[]; exemptions: Record<string, number> };
    expect(detail.warnings).toEqual([
      'Exemption "nobody" of has-ci matches no repository in scope: it excuses nothing.',
      'Exemption "pattern" of has-ci matches no repository in scope: it excuses nothing.',
      'Exemption "typo" of has-ci matches no repository in scope: it excuses nothing.',
    ]);
    expect(detail.exemptions.unmatched).toBe(3);

    // Once it finds a repository, the warning is gone; the next run says so without anything else changing.
    await updateControlRepo(control, {
      "exemptions/typo.yml": exemption("typo", spec(`['github:acme/${real}']`)),
      "exemptions/pattern.yml": null,
      "exemptions/nobody.yml": null,
    });
    const fixed = await installation.run();
    expect((fixed.stages.resolve?.detail as { warnings: string[] }).warnings).toEqual([]);
    await updateControlRepo(control, { "exemptions/typo.yml": null, "exemptions/named.yml": null, "exemptions/globbed.yml": null });
    await installation.run();
  });
});
