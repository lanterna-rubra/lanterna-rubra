import { describe, expect, test } from "bun:test";

import {
  calendarDay,
  daysBetween,
  DEFAULT_SCORING,
  effectiveStatus,
  type Exemption,
  exemptionIdentity,
  exemptionsFor,
  formatScore,
  governOutcomes,
  groupScore,
  implicitPolicy,
  isCalendarDay,
  type Policy,
  referenceMatches,
  type RepoInfo,
  resolvedParams,
  resolvePolicies,
  type ScoredResult,
  scoreRepository,
  selectorMatches,
} from "../src/index.ts";

const repo = (extra: Partial<RepoInfo> = {}): RepoInfo => ({
  name: "billing-api",
  fullName: "acme/billing-api",
  provider: "github",
  visibility: "private",
  topics: ["service", "payments"],
  languages: ["Go"],
  attributes: { tier: "1", archived: false, org: "acme" },
  ...extra,
});

const catalog = [
  { id: "a", dependsOn: [] },
  { id: "b", dependsOn: ["a"] },
  { id: "c", dependsOn: ["b"] },
  { id: "d", dependsOn: [] },
];

describe("selectors", () => {
  test("every attribute must match; a list means any of; a list-valued attribute matches when it contains one", () => {
    expect(selectorMatches({}, repo())).toBe(true);
    expect(selectorMatches({ attributes: { tier: "1", archived: false } }, repo())).toBe(true);
    // Values are compared as text, so a number in YAML matches the string a custom property holds.
    expect(selectorMatches({ attributes: { tier: 1 } }, repo())).toBe(true);
    expect(selectorMatches({ attributes: { tier: ["2", "3"] } }, repo())).toBe(false);
    expect(selectorMatches({ attributes: { topics: ["library", "service"] } }, repo())).toBe(true);
    expect(selectorMatches({ attributes: { topics: "library" } }, repo())).toBe(false);
    expect(selectorMatches({ attributes: { visibility: "private", provider: "github", name: "billing-api" } }, repo())).toBe(true);
    // An attribute the repository does not have matches nothing.
    expect(selectorMatches({ attributes: { team: "payments" } }, repo())).toBe(false);
  });

  test("exclude wins, by reference with globs, whatever the case", () => {
    expect(selectorMatches({ exclude: [{ repo: "github:acme/billing-*" }] }, repo())).toBe(false);
    expect(selectorMatches({ attributes: { tier: "1" }, exclude: [{ repo: "GitHub:ACME/Billing-API" }] }, repo())).toBe(false);
    expect(selectorMatches({ exclude: [{ repo: "github:acme/legacy-*" }, { repo: "azure-devops:acme/billing-api" }] }, repo())).toBe(true);
    expect(referenceMatches("github:*/billing-api", repo())).toBe(true);
    expect(referenceMatches("acme/billing-api", repo())).toBe(false);
    // A checkout has no provider and often no owner: there the name decides.
    const local = repo({ provider: "local", fullName: "billing-api" });
    expect(referenceMatches("github:acme/billing-api", local)).toBe(true);
    expect(referenceMatches("local:billing-*", local)).toBe(true);
    expect(referenceMatches("github:acme/other", local)).toBe(false);
  });
});

describe("policy resolution", () => {
  const policies: Policy[] = [
    {
      name: "high",
      priority: 20,
      selector: { attributes: { tier: "1" } },
      recipes: [
        { id: "c", enforcement: "enforced", params: { n: 2 }, weight: 9 },
        { id: "d", enforcement: "off" },
      ],
    },
    {
      name: "base",
      priority: 0,
      selector: {},
      recipes: [
        { id: "c", enforcement: "advisory", params: { n: 1 }, fixMode: "auto" },
        { id: "d", enforcement: "enforced" },
      ],
    },
    { name: "other", priority: 10, selector: { attributes: { tier: "2" } }, recipes: [{ id: "a", enforcement: "enforced" }] },
    { name: "stale", priority: 5, selector: {}, recipes: [{ id: "not-in-catalog", enforcement: "enforced" }] },
  ];

  test("the entry of the highest matching priority wins as a whole; off removes; dependencies are implied", () => {
    const tier1 = resolvePolicies(policies, repo(), catalog);
    expect(tier1.matched).toEqual(["base", "stale", "high"]);
    // The winning entry replaces the other entirely: `fixMode: auto` of the lower one is gone.
    expect([...tier1.applied.values()]).toEqual([
      { id: "c", enforcement: "enforced", params: { n: 2 }, weight: 9, fixMode: "manual", policy: "high" },
    ]);
    expect(tier1.implied).toEqual(["a", "b"]);
    expect(resolvedParams(tier1)).toEqual({ c: { n: 2 } });

    const tier3 = resolvePolicies(policies, repo({ attributes: { tier: "3" } }), catalog);
    expect(tier3.matched).toEqual(["base", "stale"]);
    expect([...tier3.applied.keys()]).toEqual(["c", "d"]);
    expect(tier3.applied.get("c")).toMatchObject({ enforcement: "advisory", fixMode: "auto", policy: "base" });

    // A recipe that is applied is not implied, even when another applied recipe depends on it.
    const tier2 = resolvePolicies(policies, repo({ attributes: { tier: "2" } }), catalog);
    expect([...tier2.applied.keys()]).toEqual(["a", "c", "d"]);
    expect(tier2.implied).toEqual(["b"]);
  });

  test("the key is the same for repositories treated alike, and changes with anything that decides", () => {
    const one = resolvePolicies(policies, repo(), catalog);
    const same = resolvePolicies(policies, repo({ name: "other", fullName: "acme/other", topics: [] }), catalog);
    expect(same.key).toBe(one.key);
    const changed = policies.map((policy) =>
      policy.name === "high" ? { ...policy, recipes: [{ ...policy.recipes[0], weight: 8 }, policy.recipes[1]] } : policy,
    ) as Policy[];
    expect(resolvePolicies(changed, repo(), catalog).key).not.toBe(one.key);
  });

  test("no policy matches: nothing is applied; the implicit policy applies everything, enforced", () => {
    const nothing = resolvePolicies(
      [{ name: "x", priority: 0, selector: { attributes: { tier: "9" } }, recipes: [{ id: "a", enforcement: "enforced" }] }],
      repo(),
      catalog,
    );
    expect(nothing.applied.size + nothing.implied.length).toBe(0);
    const all = resolvePolicies([implicitPolicy(catalog.map((recipe) => recipe.id))], repo(), catalog);
    expect([...all.applied.values()].map((recipe) => [recipe.id, recipe.enforcement])).toEqual([
      ["a", "enforced"],
      ["b", "enforced"],
      ["c", "enforced"],
      ["d", "enforced"],
    ]);
    expect(all.implied).toEqual([]);
  });
});

describe("exemptions", () => {
  const exemption = (extra: Partial<Exemption>): Exemption => ({
    id: "x",
    recipe: "a",
    repos: ["github:acme/billing-api"],
    reason: "r",
    permanent: false,
    expires: "2027-03-31",
    ...extra,
  });

  test("apply through their last day, cover by reference or selector, and the longest-lasting one is reported", () => {
    const list = [
      exemption({ id: "short", expires: "2027-01-10" }),
      exemption({ id: "long", expires: "2027-03-31" }),
      exemption({ id: "selector", recipe: "b", repos: { attributes: { tier: "1" } } }),
      exemption({ id: "elsewhere", recipe: "c", repos: ["github:acme/docs-*"] }),
      exemption({ id: "forever", recipe: "d", permanent: true, expires: undefined }),
    ];
    const on = (today: string) => Object.fromEntries([...exemptionsFor(list, repo(), today)].map(([recipe, item]) => [recipe, item.id]));
    expect(on("2027-01-10")).toEqual({ a: "long", b: "selector", d: "forever" });
    expect(on("2027-03-31")).toEqual({ a: "long", b: "selector", d: "forever" });
    expect(on("2027-04-01")).toEqual({ d: "forever" });
  });

  test("turn a conclusive result into exempt, and leave the others as they are", () => {
    expect(["pass", "fail", "not_applicable", "blocked", "error"].map((status) => effectiveStatus(status as never, true))).toEqual([
      "exempt",
      "exempt",
      "not_applicable",
      "blocked",
      "error",
    ]);
    expect(effectiveStatus("fail", false)).toBe("fail");
  });

  test("have an identity that survives a change of reason and date, not of target", () => {
    expect(exemptionIdentity("a", ["github:acme/x", "github:acme/y"])).toBe(exemptionIdentity("a", ["GitHub:acme/Y ", "github:acme/x"]));
    expect(exemptionIdentity("a", ["github:acme/x"])).not.toBe(exemptionIdentity("b", ["github:acme/x"]));
    expect(exemptionIdentity("a", { attributes: { tier: "1" } })).not.toBe(exemptionIdentity("a", { attributes: { tier: "2" } }));
  });

  test("days are calendar days in a time zone", () => {
    const moment = new Date("2026-12-31T23:30:00Z");
    expect(calendarDay(moment)).toBe("2026-12-31");
    expect(calendarDay(moment, "Asia/Jerusalem")).toBe("2027-01-01");
    expect(calendarDay(moment, "America/Los_Angeles")).toBe("2026-12-31");
    expect(daysBetween("2026-12-16", "2027-06-14")).toBe(180);
    expect(daysBetween("2027-01-02", "2027-01-01")).toBe(-1);
    expect([isCalendarDay("2027-02-28"), isCalendarDay("2027-02-30"), isCalendarDay("27-2-28"), isCalendarDay(20270228)]).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });
});

describe("the score", () => {
  const result = (status: ScoredResult["status"], severity: ScoredResult["severity"], extra: Partial<ScoredResult> = {}): ScoredResult => ({
    status,
    severity,
    enforcement: "enforced",
    ...extra,
  });

  test("is 100 × passed weight ÷ (passed + failed), over enforced results that passed or failed", () => {
    const score = scoreRepository([
      result("pass", "critical"),
      result("pass", "medium"),
      result("fail", "high"),
      result("fail", "low"),
      // None of these enters it:
      result("fail", "critical", { enforcement: "advisory" }),
      result("exempt", "critical"),
      result("blocked", "high"),
      result("not_applicable", "high"),
      result("error", "high"),
    ]);
    expect(score).toMatchObject({ passedWeight: 12, failedWeight: 6, grade: "C", capped: false, criticalFailures: 0 });
    expect(score.score).toBeCloseTo(66.6667, 3);
    expect(score.enforced).toEqual({ pass: 2, fail: 2, not_applicable: 1, blocked: 1, exempt: 1, error: 1 });
    expect(score.advisory).toMatchObject({ fail: 1, pass: 0 });
  });

  test("a policy's weight replaces the severity's; nothing that counts means unscored, not 0 and not 100", () => {
    expect(scoreRepository([result("pass", "low", { weight: 30 }), result("fail", "critical")]).score).toBe(75);
    for (const nothing of [[], [result("blocked", "high")], [result("fail", "high", { enforcement: "advisory" })]]) {
      expect(scoreRepository(nothing)).toMatchObject({ score: null, grade: null });
    }
    expect(scoreRepository([result("fail", "low")])).toMatchObject({ score: 0, grade: "F" });
  });

  test("grades follow the bands on the unrounded score, and a failing critical recipe caps the grade last", () => {
    const at = (passed: number, failed: number) =>
      scoreRepository([result("pass", "low", { weight: passed }), result("fail", "low", { weight: failed })]);
    expect([at(90, 10), at(8999, 1001), at(75, 25), at(60, 40), at(40, 60), at(3999, 6001)].map((score) => score.grade)).toEqual([
      "A",
      "B",
      "B",
      "C",
      "D",
      "F",
    ]);
    // 89.99 is shown as 90 and is still a B.
    expect(formatScore(at(8999, 1001).score)).toBe("90");
    expect([formatScore(66.666), formatScore(100), formatScore(null)]).toEqual(["66.7", "100", "unscored"]);

    const capped = scoreRepository([result("pass", "low", { weight: 95 }), result("fail", "critical", { weight: 5 })]);
    expect(capped).toMatchObject({ score: 95, grade: "C", capped: true, criticalFailures: 1 });
    // The cap never raises a grade, and can be moved or switched off.
    expect(scoreRepository([result("pass", "low", { weight: 1 }), result("fail", "critical")])).toMatchObject({
      grade: "F",
      capped: false,
    });
    const rules = (criticalCap: "B" | "none") => ({ ...DEFAULT_SCORING, criticalCap });
    const same = [result("pass", "low", { weight: 95 }), result("fail", "critical", { weight: 5 })];
    expect([scoreRepository(same, rules("B")).grade, scoreRepository(same, rules("none")).grade]).toEqual(["B", "A"]);
    // An exempted or advisory critical failure does not cap.
    expect(
      scoreRepository([result("pass", "low"), result("exempt", "critical"), result("fail", "critical", { enforcement: "advisory" })]).grade,
    ).toBe("A");
  });

  test("a group's score is the mean of its scored members", () => {
    expect(groupScore([100, 50, null])).toBe(75);
    expect(groupScore([null, null])).toBeNull();
  });

  test("governOutcomes ties resolution, exemptions and score together", () => {
    const resolution = resolvePolicies(
      [
        {
          name: "p",
          priority: 0,
          selector: {},
          recipes: [
            { id: "c", enforcement: "enforced" },
            { id: "d", enforcement: "advisory", weight: 3 },
          ],
        },
      ],
      repo(),
      catalog,
    );
    const exemptions = new Map([
      ["c", { id: "x", recipe: "c", repos: ["*"], reason: "because", permanent: false, expires: "2027-01-01", ticket: "T-1" } as Exemption],
      ["a", { id: "y", recipe: "a", repos: ["*"], reason: "not applied", permanent: true } as Exemption],
    ]);
    const { results, score } = governOutcomes(
      [
        { recipeId: "a", status: "fail", severity: "high" },
        { recipeId: "b", status: "blocked", severity: "high" },
        { recipeId: "c", status: "fail", severity: "critical" },
        { recipeId: "d", status: "pass", severity: "low" },
      ],
      resolution,
      exemptions,
    );
    expect(results).toEqual([
      // Implied: evaluated, not applied — an exemption for it changes nothing.
      { recipeId: "a", rawStatus: "fail", status: "fail", enforcement: null, weight: null, policy: null, exemption: null },
      { recipeId: "b", rawStatus: "blocked", status: "blocked", enforcement: null, weight: null, policy: null, exemption: null },
      {
        recipeId: "c",
        rawStatus: "fail",
        status: "exempt",
        enforcement: "enforced",
        weight: 10,
        policy: "p",
        exemption: { id: "x", reason: "because", permanent: false, ticket: "T-1", expires: "2027-01-01" },
      },
      { recipeId: "d", rawStatus: "pass", status: "pass", enforcement: "advisory", weight: 3, policy: "p", exemption: null },
    ]);
    expect(score).toMatchObject({ score: null, enforced: { exempt: 1 }, advisory: { pass: 1 } });
  });
});

describe("a reference to a repository whose name is not GitHub's kind", () => {
  // At Azure DevOps the owner is a project: its name and a repository's may hold spaces and upper case.
  const repo = { provider: "azure-devops" as const, fullName: "Payments Platform/Billing API" };

  test("the name is written as the provider writes it, and compared without regard to case", () => {
    expect(referenceMatches("azure-devops:Payments Platform/Billing API", repo)).toBe(true);
    expect(referenceMatches("azure-devops:payments platform/billing api", repo)).toBe(true);
    expect(referenceMatches("  azure-devops:Payments Platform/Billing API  ", repo)).toBe(true);
    expect(referenceMatches("azure-devops:Payments Platform/Billing", repo)).toBe(false);
    expect(referenceMatches("github:Payments Platform/Billing API", repo)).toBe(false);
  });

  test("globs take a project whole, or part of a name", () => {
    expect(referenceMatches("azure-devops:Payments Platform/*", repo)).toBe(true);
    expect(referenceMatches("azure-devops:*/Billing*", repo)).toBe(true);
    expect(referenceMatches("azure-devops:Payments*/* API", repo)).toBe(true);
    expect(referenceMatches("azure-devops:Other Project/*", repo)).toBe(false);
  });
});
