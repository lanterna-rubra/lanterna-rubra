/**
 * A generated estate through thirty simulated nights (M2 Z3 and Z5).
 *
 * Every night some repositories change; on the tenth a policy promotes a recipe, on the
 * twentieth the catalog gains one, and in between an exemption runs out. After every run the
 * stored score of every repository is compared with a computation made here — from the stored
 * raw statuses, and from the policies and exemptions as this file knows them, sharing no code
 * with the engine. At the end, the trends are read back through the API, from snapshots alone.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { calendarDay, MemoryProvider } from "@lanterna-rubra/core";

import { createApp } from "../src/api/app.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";

type Enforcement = "enforced" | "advisory" | "off";
type Severity = "critical" | "high" | "medium" | "low";

interface RecipeSpec {
  severity: Severity;
  /** The recipe passes where this file exists. */
  marker: string;
  dependsOn?: string;
  /** The recipe is about repositories that have this file. */
  onlyWith?: string;
}
interface PolicySpec {
  name: string;
  priority: number;
  where?: [attribute: string, value: string];
  excludePrefix?: string;
  entries: Record<string, { enforcement: Enforcement; weight?: number }>;
}
interface ExemptionSpec {
  name: string;
  recipe: string;
  names?: string[];
  where?: [attribute: string, value: string];
  /** The last night it holds; absent for a permanent one. */
  lastNight?: number;
}
interface Estate {
  name: string;
  team: string;
  tier: string;
  kind: string;
  visibility: string;
  files: Set<string>;
}

const WEIGHT: Record<Severity, number> = { critical: 10, high: 5, medium: 2, low: 1 };
const NIGHTS = 30;
const PROMOTION = 10;
const NEW_RECIPE = 20;
const EXEMPTION_ENDS = 13;

const recipes: Record<string, RecipeSpec> = {
  "sec-policy": { severity: "critical", marker: "SECURITY.md" },
  owners: { severity: "high", marker: "CODEOWNERS" },
  ci: { severity: "high", marker: "ci.yml" },
  readme: { severity: "medium", marker: "README.md" },
  "readme-sections": { severity: "medium", marker: "SECTIONS.md", dependsOn: "readme" },
  license: { severity: "medium", marker: "LICENSE" },
  editorconfig: { severity: "low", marker: ".editorconfig" },
  lockfile: { severity: "low", marker: "bun.lock", onlyWith: "package.json" },
};
const policies: PolicySpec[] = [
  {
    name: "baseline",
    priority: 0,
    excludePrefix: "scratch-",
    entries: {
      "sec-policy": { enforcement: "enforced" },
      owners: { enforcement: "advisory" },
      ci: { enforcement: "enforced" },
      readme: { enforcement: "enforced" },
      license: { enforcement: "enforced" },
      editorconfig: { enforcement: "advisory" },
      lockfile: { enforcement: "enforced" },
    },
  },
  { name: "scratch", priority: 1, where: ["kind", "scratch"], entries: { editorconfig: { enforcement: "advisory" } } },
  {
    name: "tier-1",
    priority: 10,
    where: ["tier", "1"],
    entries: {
      owners: { enforcement: "enforced", weight: 12 },
      ci: { enforcement: "enforced", weight: 20 },
      "readme-sections": { enforcement: "enforced" },
      editorconfig: { enforcement: "enforced" },
    },
  },
  { name: "team-d", priority: 20, where: ["team", "d"], entries: { ci: { enforcement: "off" }, license: { enforcement: "advisory" } } },
];
const exemptions: ExemptionSpec[] = [
  { name: "team-c-license", recipe: "license", where: ["team", "c"] },
  { name: "two-without-policy", recipe: "sec-policy", names: ["repo-03", "repo-07", "repo-11", "repo-19"], lastNight: EXEMPTION_ENDS },
];

const recipeYaml = (id: string, spec: RecipeSpec) => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: ${id}, version: 1.0.0, title: ${id}, description: ${id}., severity: ${spec.severity} }
spec:
${spec.onlyWith ? `  appliesTo:\n    fileExists: ${spec.onlyWith}\n` : ""}${spec.dependsOn ? `  dependsOn: [${spec.dependsOn}]\n` : ""}  check:
    fileExists: "${spec.marker}"
`;
const policyYaml = (policy: PolicySpec) => `apiVersion: lanterna-rubra/v1
kind: Policy
metadata: { name: ${policy.name}, priority: ${policy.priority} }
spec:
${
  policy.where || policy.excludePrefix
    ? `  selector:\n${policy.where ? `    attributes: { ${policy.where[0]}: "${policy.where[1]}" }\n` : ""}${
        policy.excludePrefix ? `    exclude: [{ repo: "github:acme/${policy.excludePrefix}*" }]\n` : ""
      }`
    : ""
}  recipes:
${Object.entries(policy.entries)
  .map(([id, entry]) => `    - { id: ${id}, enforcement: ${entry.enforcement}${entry.weight ? `, weight: ${entry.weight}` : ""} }`)
  .join("\n")}
`;

/** Deterministic: the same estate and the same thirty nights on every machine. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("a generated estate through thirty nights", () => {
  let provider: MemoryProvider;
  let control: string;
  let installation: TestInstallation;
  const start = new Date();
  let clock = start;
  const dayOf = (night: number) => calendarDay(new Date(start.getTime() + (night - 1) * 86_400_000));
  const estate: Estate[] = [];
  const next = random(20270301);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const MARKERS = () => [...new Set(Object.values(recipes).flatMap((spec) => [spec.marker, ...(spec.onlyWith ? [spec.onlyWith] : [])]))];

  const exemptionYaml = (spec: ExemptionSpec) => `apiVersion: lanterna-rubra/v1
kind: Exemption
metadata: { name: ${spec.name} }
spec:
  recipe: ${spec.recipe}
  repos: ${spec.names ? JSON.stringify(spec.names.map((name) => `github:acme/${name}`)) : `{ attributes: { ${spec.where?.[0]}: "${spec.where?.[1]}" } }`}
  reason: Agreed with the platform team.
  ${spec.lastNight ? `expires: ${dayOf(spec.lastNight)}` : "permanent: true"}
`;
  const controlFiles = () => ({
    ...Object.fromEntries(Object.entries(recipes).map(([id, spec]) => [`recipes/${id}.yml`, recipeYaml(id, spec)])),
    "policies/all.yml": policies.map(policyYaml).join("---\n"),
    "exemptions/all.yml": exemptions.map(exemptionYaml).join("---\n"),
  });

  // ---- The reference: what this file says the engine should have stored -----------------------

  const matches = (repo: Estate, where?: [string, string]) =>
    where === undefined || (repo as unknown as Record<string, string>)[where[0]] === where[1];
  interface Expected {
    policies: string[];
    /** recipe → how it is applied; null for a recipe evaluated only because another depends on it. */
    applied: Map<string, { enforcement: "enforced" | "advisory"; weight: number; policy: string } | null>;
  }
  const resolve = (repo: Estate): Expected => {
    const matching = policies
      .filter((policy) => matches(repo, policy.where) && !(policy.excludePrefix && repo.name.startsWith(policy.excludePrefix)))
      .sort((a, b) => a.priority - b.priority);
    const applied: Expected["applied"] = new Map();
    for (const id of Object.keys(recipes)) {
      const winner = matching.filter((policy) => policy.entries[id]).at(-1);
      const entry = winner?.entries[id];
      if (!winner || !entry || entry.enforcement === "off") continue;
      applied.set(id, {
        enforcement: entry.enforcement,
        weight: entry.weight ?? WEIGHT[(recipes[id] as RecipeSpec).severity],
        policy: winner.name,
      });
    }
    for (const id of [...applied.keys()]) {
      const needs = recipes[id]?.dependsOn;
      if (needs && !applied.has(needs)) applied.set(needs, null);
    }
    return { policies: matching.map((policy) => policy.name), applied };
  };
  const rawStatus = (repo: Estate, id: string): string => {
    const spec = recipes[id] as RecipeSpec;
    if (spec.onlyWith && !repo.files.has(spec.onlyWith)) return "not_applicable";
    if (spec.dependsOn && rawStatus(repo, spec.dependsOn) !== "pass") return "blocked";
    return repo.files.has(spec.marker) ? "pass" : "fail";
  };
  const exemptionFor = (repo: Estate, id: string, night: number) =>
    exemptions.find(
      (spec) =>
        spec.recipe === id &&
        (spec.lastNight === undefined || night <= spec.lastNight) &&
        (spec.names ? spec.names.includes(repo.name) : matches(repo, spec.where)),
    );
  const gradeOf = (score: number) => (score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F");
  interface Reference {
    pairs: Record<string, string>;
    score: number | null;
    grade: string | null;
    capped: boolean;
    exempt: number;
  }
  const referenceOf = (repo: Estate, night: number): Reference => {
    const { applied } = resolve(repo);
    const out: Reference = { pairs: {}, score: null, grade: null, capped: false, exempt: 0 };
    let passed = 0;
    let failed = 0;
    let critical = false;
    for (const [id, how] of applied) {
      const raw = rawStatus(repo, id);
      const exemption = how && (raw === "pass" || raw === "fail") ? exemptionFor(repo, id, night) : undefined;
      const effective = exemption ? "exempt" : raw;
      out.pairs[id] = [raw, effective, how?.enforcement ?? "-", how?.weight ?? "-", how?.policy ?? "-", exemption?.name ?? "-"].join(" ");
      if (!how) continue;
      if (effective === "exempt" && how.enforcement === "enforced") out.exempt++;
      if (how.enforcement !== "enforced") continue;
      if (effective === "pass") passed += how.weight;
      if (effective === "fail") {
        failed += how.weight;
        if (recipes[id]?.severity === "critical") critical = true;
      }
    }
    if (passed + failed > 0) {
      out.score = (100 * passed) / (passed + failed);
      const grade = gradeOf(out.score);
      out.capped = critical && (grade === "A" || grade === "B");
      out.grade = out.capped ? "C" : grade;
    }
    return out;
  };
  const mean = (scores: Array<number | null>) => {
    const scored = scores.filter((score): score is number => score !== null);
    return scored.length === 0 ? null : scored.reduce((sum, score) => sum + score, 0) / scored.length;
  };

  /** Open findings as the reference keeps them from night to night: pair → how it is applied. */
  const openFindings = new Map<string, { enforcement: string; night: number; regression: boolean }>();
  /** Pairs whose last finding ended by being fixed: the next one is a regression. */
  const lastFixed = new Set<string>();
  /** Every finding the reference closed. */
  const findingLog: string[] = [];
  const totals = { fixed: 0, regressions: 0, resolveSeconds: 0, oldest: 0 };
  /** What the reference said on each night, to be compared with the trends at the end. */
  const history: Array<{
    day: string;
    all: number | null;
    teams: Record<string, number | null>;
    open: number;
    unscored: number;
    compliance: Record<string, number | null>;
  }> = [];

  const compareNight = async (night: number) => {
    const day = dayOf(night);
    const stored = await installation.db
      .selectFrom("result_state")
      .innerJoin("repository", "repository.id", "result_state.repository_id")
      .select(["repository.name", "recipe_id", "raw_status", "effective_status", "enforcement", "weight", "policy", "exemption_id"])
      .execute();
    const storedPairs = new Map<string, Record<string, string>>();
    for (const row of stored) {
      const pairs = storedPairs.get(row.name) ?? {};
      pairs[row.recipe_id] = [
        row.raw_status,
        row.effective_status,
        row.enforcement ?? "-",
        row.weight ?? "-",
        row.policy ?? "-",
        row.exemption_id ?? "-",
      ].join(" ");
      storedPairs.set(row.name, pairs);
    }
    const scores = new Map(
      (
        await installation.db
          .selectFrom("repository_score")
          .innerJoin("repository", "repository.id", "repository_score.repository_id")
          .select(["repository.name", "score", "grade", "capped", "policies"])
          .execute()
      ).map((row) => [row.name, row]),
    );
    const daily = new Map(
      (
        await installation.db
          .selectFrom("repo_score_daily")
          .innerJoin("repository", "repository.id", "repo_score_daily.repository_id")
          .select(["repository.name", "repo_score_daily.score", "repo_score_daily.grade"])
          .where("day", "=", day)
          .execute()
      ).map((row) => [row.name, row]),
    );
    expect(daily.size, `night ${night}`).toBe(estate.length);

    const references = new Map(estate.map((repo) => [repo.name, referenceOf(repo, night)]));
    // Findings, as the reference keeps them: a failure opens one; passing, being exempted, not
    // being applicable or not being applied any more closes it, each with its reason. A pair
    // that becomes blocked closes nothing — nothing is known to have been fixed.
    const tonight = { opened: 0, fixed: 0, regressions: 0, resolveSeconds: 0 };
    for (const repo of estate) {
      for (const id of Object.keys(recipes)) {
        const key = `${repo.name}/${id}`;
        const [, effective, enforcement] = ((references.get(repo.name) as Reference).pairs[id] ?? "- - -").split(" ");
        const finding = openFindings.get(key);
        const reason =
          enforcement === "-"
            ? "not_applied"
            : effective === "pass"
              ? "fixed"
              : effective === "exempt"
                ? "exempted"
                : effective === "not_applicable"
                  ? "not_applicable"
                  : undefined;
        if (reason) {
          if (!finding) continue;
          openFindings.delete(key);
          findingLog.push(
            `${key} ${finding.enforcement} ${dayOf(finding.night)}..${day} ${reason}${finding.regression ? " regression" : ""}`,
          );
          if (reason === "fixed") lastFixed.add(key);
          else lastFixed.delete(key);
          if (reason === "fixed" && finding.enforcement === "enforced") {
            tonight.fixed++;
            tonight.resolveSeconds += (night - finding.night) * 86_400;
          }
        } else if (finding) {
          finding.enforcement = enforcement as string;
        } else if (effective === "fail") {
          const regression = lastFixed.has(key);
          openFindings.set(key, { enforcement: enforcement as string, night, regression });
          if (enforcement === "enforced") {
            tonight.opened++;
            if (regression) tonight.regressions++;
          }
        }
      }
    }
    const enforcedOpen = (members: Estate[]) =>
      members.flatMap((repo) =>
        Object.keys(recipes).flatMap((id) => {
          const finding = openFindings.get(`${repo.name}/${id}`);
          return finding?.enforcement === "enforced" ? [finding] : [];
        }),
      );
    const openEnforced = (members: Estate[]) => enforcedOpen(members).length;
    for (const repo of estate) {
      const expected = references.get(repo.name) as Reference;
      const label = `night ${night}, ${repo.name}`;
      // Which recipes are there at all, and everything stored about each.
      expect(storedPairs.get(repo.name) ?? {}, label).toEqual(expected.pairs);
      const score = scores.get(repo.name);
      expect(score?.policies, label).toEqual(resolve(repo).policies);
      expect([score?.grade ?? null, score?.capped ?? false], label).toEqual([expected.grade, expected.capped]);
      if (expected.score === null) expect(score?.score ?? null, label).toBeNull();
      else expect(score?.score as number, label).toBeCloseTo(expected.score, 9);
      // The day's snapshot says the same as the current score.
      expect([daily.get(repo.name)?.score ?? null, daily.get(repo.name)?.grade ?? null], label).toEqual([
        score?.score ?? null,
        score?.grade ?? null,
      ]);
    }

    // Groups: the plain mean of the scored repositories of each.
    const rollups = new Map(
      (await installation.db.selectFrom("rollup_daily").selectAll().where("day", "=", day).execute()).map((row) => [
        `${row.dimension}=${row.value}`,
        row,
      ]),
    );
    const group = (members: Estate[]) => mean(members.map((repo) => (references.get(repo.name) as Reference).score));
    const check = (key: string, members: Estate[]) => {
      const row = rollups.get(key);
      const expected = group(members);
      expect(row?.repositories, `night ${night}, ${key}`).toBe(members.length);
      expect(row?.unscored, `night ${night}, ${key}`).toBe(
        members.filter((repo) => (references.get(repo.name) as Reference).score === null).length,
      );
      if (expected === null) expect(row?.score ?? null).toBeNull();
      else expect(row?.score as number, `night ${night}, ${key}`).toBeCloseTo(expected, 9);
      const grades: Record<string, number> = {};
      for (const repo of members) {
        const grade = (references.get(repo.name) as Reference).grade;
        if (grade) grades[grade] = (grades[grade] ?? 0) + 1;
      }
      expect(row?.grades, `night ${night}, ${key}`).toEqual(grades);
      const exempt = members.reduce((total, repo) => total + (references.get(repo.name) as Reference).exempt, 0);
      expect([row?.metrics.open, row?.metrics.exempt], `night ${night}, ${key}`).toEqual([openEnforced(members), exempt]);
    };
    check("all=all", estate);
    // The whole estate's figures of the day: what opened, what was fixed and how long it had
    // taken, what came back, and how old the open ones are.
    const ages = [0, 0, 0, 0];
    for (const finding of enforcedOpen(estate)) {
      const age = night - finding.night;
      ages[age <= 7 ? 0 : age <= 30 ? 1 : age <= 90 ? 2 : 3] = (ages[age <= 7 ? 0 : age <= 30 ? 1 : age <= 90 ? 2 : 3] as number) + 1;
    }
    const {
      open: _open,
      exempt: _exempt,
      exemptDays: _exemptDays,
      ...figures
    } = (rollups.get("all=all") as NonNullable<ReturnType<typeof rollups.get>>).metrics;
    expect<unknown>(figures, `night ${night}`).toEqual({ ...tonight, ages });
    totals.fixed += tonight.fixed;
    totals.regressions += tonight.regressions;
    totals.resolveSeconds += tonight.resolveSeconds;
    totals.oldest = Math.max(totals.oldest, ...enforcedOpen(estate).map((finding) => night - finding.night));
    const teams: Record<string, number | null> = {};
    for (const team of ["a", "b", "c", "d"]) {
      const members = estate.filter((repo) => repo.team === team);
      check(`team=${team}`, members);
      teams[team] = group(members);
    }
    for (const visibility of ["private", "public"])
      check(
        `visibility=${visibility}`,
        estate.filter((repo) => repo.visibility === visibility),
      );
    for (const tier of ["1", "2", "3"])
      check(
        `tier=${tier}`,
        estate.filter((repo) => repo.tier === tier),
      );

    // Recipes: of the repositories a recipe is applied to — enforced or advisory — the share that pass.
    const compliance: Record<string, number | null> = {};
    const recipeRows = new Map(
      (await installation.db.selectFrom("recipe_daily").selectAll().where("day", "=", day).execute()).map((row) => [row.recipe_id, row]),
    );
    expect([...recipeRows.keys()].sort(), `night ${night}`).toEqual(Object.keys(recipes).sort());
    for (const id of Object.keys(recipes)) {
      const count = { enforced: { pass: 0, fail: 0 }, advisory: { pass: 0, fail: 0 } };
      for (const repo of estate) {
        const [, effective, enforcement] = ((references.get(repo.name) as Reference).pairs[id] ?? "").split(" ");
        if ((enforcement === "enforced" || enforcement === "advisory") && (effective === "pass" || effective === "fail"))
          count[enforcement][effective]++;
      }
      const pass = count.enforced.pass + count.advisory.pass;
      const fail = count.enforced.fail + count.advisory.fail;
      compliance[id] = pass + fail === 0 ? null : pass / (pass + fail);
      const row = recipeRows.get(id);
      expect([row?.enforced.pass, row?.enforced.fail, row?.advisory.pass, row?.advisory.fail], `night ${night}, ${id}`).toEqual([
        count.enforced.pass,
        count.enforced.fail,
        count.advisory.pass,
        count.advisory.fail,
      ]);
      if (compliance[id] === null) expect(row?.compliance ?? null).toBeNull();
      else expect(row?.compliance as number, `night ${night}, ${id}`).toBeCloseTo(compliance[id] as number, 9);
    }

    // Findings: the open ones are exactly those the reference holds open, each as it is applied now.
    const open = (
      await installation.db
        .selectFrom("finding")
        .innerJoin("repository", "repository.id", "finding.repository_id")
        .select(["repository.name", "recipe_id", "enforcement"])
        .where("closed_at", "is", null)
        .execute()
    ).map((row) => `${row.name}/${row.recipe_id} ${row.enforcement}`);
    expect(open.sort(), `night ${night}`).toEqual([...openFindings].map(([key, finding]) => `${key} ${finding.enforcement}`).sort());

    history.push({
      day,
      all: group(estate),
      teams,
      open: openEnforced(estate),
      unscored: estate.filter((repo) => (references.get(repo.name) as Reference).score === null).length,
      compliance,
    });
  };

  beforeAll(async () => {
    provider = new MemoryProvider("acme");
    const markers = MARKERS();
    for (let index = 0; index < 60; index++) {
      const repo: Estate = {
        name: `repo-${String(index).padStart(2, "0")}`,
        team: pick(["a", "b", "c", "d"]),
        tier: pick(["1", "2", "2", "3"]),
        kind: "service",
        visibility: next() < 0.3 ? "public" : "private",
        // A third of the estate is in good shape, the rest is not.
        files: new Set(markers.filter(() => next() < (index % 3 === 0 ? 0.95 : 0.6))),
      };
      estate.push(repo);
    }
    // Repositories no policy enforces anything on: unscored, and they stay out of every mean.
    for (let index = 0; index < 4; index++) {
      estate.push({
        name: `scratch-${index}`,
        team: pick(["a", "b"]),
        tier: "3",
        kind: "scratch",
        visibility: "private",
        files: new Set(index % 2 ? [".editorconfig"] : []),
      });
    }
    // One that does everything but the critical thing, and is left alone: a B by the number, held at C.
    estate.push({
      name: "pinned-0",
      team: "a",
      tier: "1",
      kind: "pinned",
      visibility: "private",
      files: new Set(markers.filter((file) => file !== "SECURITY.md")),
    });
    for (const repo of estate) {
      provider.add({
        name: repo.name,
        files: { "notes.txt": repo.name, ...Object.fromEntries([...repo.files].map((file) => [file, "x\n"])) },
        visibility: repo.visibility,
        properties: { team: repo.team, tier: repo.tier, kind: repo.kind },
      });
    }
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\nrollups:\n  dimensions: [team, tier]\n"),
      ...controlFiles(),
    });
    installation = await testInstallation({
      control,
      kit: providerKit({ main: provider }),
      scheduler: { now: () => clock },
      worker: { now: () => clock },
    });
  }, 120_000);
  afterAll(async () => {
    await installation?.close();
    if (control) await rm(control, { recursive: true, force: true });
  });

  test("Z3: every night, every stored score, group score and compliance equals the reference", async () => {
    for (let night = 1; night <= NIGHTS; night++) {
      clock = new Date(start.getTime() + (night - 1) * 86_400_000);
      if (night > 1) {
        // A few repositories gain or lose a file; one changes hands.
        for (let change = 0; change < 6; change++) {
          const repo = pick(estate.filter((candidate) => candidate.kind !== "pinned"));
          const file = pick(MARKERS());
          if (repo.files.has(file)) {
            repo.files.delete(file);
            provider.push(repo.name, { [file]: null });
          } else {
            repo.files.add(file);
            provider.push(repo.name, { [file]: "x\n" });
          }
        }
        const moved = pick(estate.filter((repo) => repo.kind === "service"));
        moved.team = pick(["a", "b", "c", "d"]);
        moved.tier = pick(["1", "2", "3"]);
        provider.update(moved.name, { properties: { team: moved.team, tier: moved.tier, kind: moved.kind } });
      }
      if (night === PROMOTION) {
        (policies[0] as PolicySpec).entries.owners = { enforcement: "enforced" };
        await updateControlRepo(control, controlFiles());
      }
      if (night === NEW_RECIPE) {
        recipes.gitignore = { severity: "low", marker: ".gitignore" };
        (policies[0] as PolicySpec).entries.gitignore = { enforcement: "enforced", weight: 3 };
        await updateControlRepo(control, controlFiles());
      }
      const run = await installation.run();
      expect([night, run.status, run.error ?? null]).toEqual([night, "completed", null]);
      await compareNight(night);
    }
    // The estate was worth comparing: every grade, capped ones, unscored ones, exemptions of both kinds.
    const last = estate.map((repo) => referenceOf(repo, NIGHTS));
    expect(new Set(last.map((reference) => reference.grade)).size).toBeGreaterThanOrEqual(4);
    expect(last.filter((reference) => reference.score === null).length).toBe(4);
    expect(last.filter((reference) => reference.capped).map((reference) => reference.grade)).toContain("C");
    expect(estate.reduce((total, repo) => total + referenceOf(repo, 1).exempt, 0)).toBeGreaterThan(3);
  }, 300_000);

  test("Z6: every finding there ever was — its period, its reason, whether it came back — and the time to resolve", async () => {
    const closed = (
      await installation.db
        .selectFrom("finding")
        .innerJoin("repository", "repository.id", "finding.repository_id")
        .select(["repository.name", "recipe_id", "enforcement", "opened_at", "closed_at", "close_reason", "regression"])
        .where("closed_at", "is not", null)
        .execute()
    ).map(
      (row) =>
        `${row.name}/${row.recipe_id} ${row.enforcement} ${calendarDay(row.opened_at)}..${calendarDay(row.closed_at as Date)} ${row.close_reason}${row.regression ? " regression" : ""}`,
    );
    expect(closed.sort()).toEqual([...findingLog].sort());
    // The month had all of it: every reason but leaving the scope, regressions, and findings old enough for the second age band.
    const reasons = new Set(findingLog.map((line) => line.split(" ")[3]));
    expect([...reasons].sort()).toEqual(["exempted", "fixed", "not_applicable", "not_applied"]);
    expect(totals.fixed).toBeGreaterThan(20);
    expect(totals.regressions).toBeGreaterThan(0);
    expect(totals.oldest).toBeGreaterThan(7);

    // Mean time to resolve over the month, as a reader of the trend would compute it.
    const rows = await installation.db.selectFrom("rollup_daily").select("metrics").where("dimension", "=", "all").execute();
    const fixed = rows.reduce((total, row) => total + row.metrics.fixed, 0);
    const seconds = rows.reduce((total, row) => total + row.metrics.resolveSeconds, 0);
    expect([fixed, seconds]).toEqual([totals.fixed, totals.resolveSeconds]);
    expect(seconds / fixed / 86_400).toBeGreaterThan(1);
  });

  test("Z5: thirty nights are thirty points, read from snapshots alone, with what changed marked on its day", async () => {
    const TOKEN = "estate-test-token-0123456789";
    const app = createApp({ db: installation.db, log: installation.log, api: { tokens: [{ name: "test", token: TOKEN }] } });
    const get = async (path: string) => {
      const response = await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(`${path}: ${response.status}`).toBe(`${path}: 200`);
      return (await response.json()) as { items: Array<Record<string, any>> };
    };
    const period = `from=${dayOf(1)}&to=${dayOf(NIGHTS)}`;

    // Nothing but the snapshot tables may be read: the results are taken away for the duration.
    await installation.db.schema.alterTable("result_state").renameTo("result_state_hidden").execute();
    await installation.db.schema.alterTable("finding").renameTo("finding_hidden").execute();
    try {
      const all = (await get(`/rollups/all/trend?value=all&${period}`)).items;
      expect(all.map((item) => item.day)).toEqual(history.map((night) => night.day));
      expect(all.length).toBe(NIGHTS);
      for (const [index, item] of all.entries()) {
        const night = history[index] as (typeof history)[number];
        expect(item.score as number, night.day).toBeCloseTo(night.all as number, 9);
        expect([item.repositories, item.unscored, item.metrics.open], night.day).toEqual([estate.length, night.unscored, night.open]);
      }
      for (const team of ["a", "b", "c", "d"]) {
        const trend = (await get(`/rollups/team/trend?value=${team}&${period}`)).items;
        expect(trend.length).toBe(NIGHTS);
        for (const [index, item] of trend.entries()) {
          const expected = (history[index] as (typeof history)[number]).teams[team] as number | null;
          if (expected === null) expect(item.score).toBeNull();
          else expect(item.score as number).toBeCloseTo(expected, 9);
        }
      }
      for (const id of ["sec-policy", "owners", "gitignore"]) {
        const trend = (await get(`/recipes/${id}/trend?${period}`)).items;
        // A recipe has a point for every night it was in the catalog.
        expect(trend.map((item) => item.day)).toEqual(history.filter((night) => id in night.compliance).map((night) => night.day));
        for (const item of trend) {
          const expected = history.find((night) => night.day === item.day)?.compliance[id] as number | null;
          if (expected === null) expect(item.compliance).toBeNull();
          else expect(item.compliance as number).toBeCloseTo(expected, 9);
        }
      }
      expect((await get(`/recipes/gitignore/trend?${period}`)).items.length).toBe(NIGHTS - NEW_RECIPE + 1);
      const one = (await get(`/repositories/1/trend?${period}`)).items;
      expect(one.length).toBe(NIGHTS);
      // A shorter period is a part of the same line.
      const week = (await get(`/rollups/all/trend?value=all&from=${dayOf(8)}&to=${dayOf(14)}`)).items;
      expect(week).toEqual(all.slice(7, 14));

      const noted = (await get(`/annotations?${period}&limit=500`)).items;
      const on = (night: number) => noted.filter((item) => item.day === dayOf(night)).map((item) => [item.kind, item.subject]);
      expect(on(PROMOTION)).toEqual([["policy_changed", "baseline"]]);
      expect(noted.find((item) => item.day === dayOf(PROMOTION))?.detail).toEqual({
        promoted: [{ recipe: "owners", from: "advisory", to: "enforced" }],
      });
      expect(on(NEW_RECIPE).sort()).toEqual([
        ["policy_changed", "baseline"],
        ["recipe_added", "gitignore"],
      ]);
      // The day after its last day, without a commit to the control repo.
      expect(on(EXEMPTION_ENDS + 1)).toEqual([["exemption_expired", "two-without-policy"]]);
      // Nights on which the control repo did not change carry nothing.
      const quiet = new Set([dayOf(1), dayOf(PROMOTION), dayOf(NEW_RECIPE), dayOf(EXEMPTION_ENDS + 1)]);
      expect(noted.filter((item) => !quiet.has(item.day))).toEqual([]);
    } finally {
      await installation.db.schema.alterTable("result_state_hidden").renameTo("result_state").execute();
      await installation.db.schema.alterTable("finding_hidden").renameTo("finding").execute();
    }

    // The promotion is visible where it should be: the recipe's enforced population grew that night.
    const owners = await installation.db
      .selectFrom("recipe_daily")
      .select(["day", "enforced"])
      .where("recipe_id", "=", "owners")
      .orderBy("day")
      .execute();
    const population = (night: number) => {
      const row = owners.find((candidate) => candidate.day === dayOf(night));
      return (row?.enforced.pass ?? 0) + (row?.enforced.fail ?? 0);
    };
    expect(population(PROMOTION)).toBeGreaterThan(population(PROMOTION - 1) * 2);
  }, 120_000);
});
