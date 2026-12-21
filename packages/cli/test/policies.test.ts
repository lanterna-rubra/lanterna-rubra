/**
 * Policies, exemptions and the score on the command line: what `lr run` applies to a checkout,
 * what `lr validate` refuses, and what `lr init` and `lr policy new` write.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { controlRepo, installStarterPackages, linkSdk, lr, tempDir, write, yamlRecipe } from "./helpers.ts";

const exists = (id: string, file: string, severity = "medium", extra = "") =>
  yamlRecipe(id, `  check:\n    fileExists: ${file}`, extra).replace("severity: medium", `severity: ${severity}`);

const policy = (name: string, priority: number, body: string) =>
  `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: ${name}\n  priority: ${priority}\nspec:\n${body}\n`;

const exemption = (spec: string, name?: string) =>
  `apiVersion: lanterna-rubra/v1\nkind: Exemption\n${name ? `metadata:\n  name: ${name}\n` : ""}spec:\n${spec}\n`;

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** Four recipes: one critical, one high, one low, and one that depends on the high one. */
function recipes(): Record<string, string> {
  return {
    "recipes/has-license.yml": exists("has-license", "LICENSE", "critical"),
    "recipes/has-readme.yml": exists("has-readme", "README.md", "high"),
    "recipes/has-notes.yml": exists("has-notes", "NOTES.md", "low"),
    "recipes/readme-titled.yml": yamlRecipe(
      "readme-titled",
      "  dependsOn: [has-readme]\n  params:\n    title: { type: string, default: '^# ' }\n  check:\n    fileMatches: { path: README.md, pattern: '{{params.title}}' }",
    ),
  };
}

interface Row {
  recipeId: string;
  status: string;
  rawStatus: string;
  enforcement: string | null;
  policy: string | null;
  weight: number | null;
  exemption: { id: string; reason: string } | null;
}

async function run(root: string, repo: string, ...args: string[]) {
  const result = await lr(["run", "--repo", repo, "--format", "json", ...args], root);
  const json = result.json();
  const rows = Object.fromEntries((json.results as Row[]).map((row) => [row.recipeId, row]));
  return { code: result.code, json, rows };
}

describe("lr run with policies", () => {
  test("evaluates what the matching policies apply, with the winning entry's enforcement, parameters and weight", async () => {
    const root = controlRepo({
      ...recipes(),
      "policies/baseline.yml": policy(
        "baseline",
        0,
        "  recipes:\n    - { id: has-license, enforcement: enforced }\n    - { id: has-notes, enforcement: advisory }\n    - { id: readme-titled, enforcement: enforced }",
      ),
      // Matches only repositories of the payments team, and decides for the recipes it mentions.
      "policies/payments.yml": policy(
        "payments",
        10,
        "  selector:\n    attributes: { team: [payments, billing] }\n  recipes:\n    - { id: has-notes, enforcement: enforced, weight: 7 }\n    - { id: readme-titled, enforcement: advisory, params: { title: '^Payments' } }\n    - { id: has-license, enforcement: off }",
      ),
    });
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r\n" });

    const plain = await run(root, repo);
    expect(plain.json.policies).toEqual(["baseline"]);
    // `has-readme` is in no policy: it is evaluated because `readme-titled` depends on it, and counts nowhere.
    expect(plain.rows).toMatchObject({
      "has-license": { status: "fail", enforcement: "enforced", policy: "baseline", weight: 10 },
      "has-notes": { status: "fail", enforcement: "advisory", policy: "baseline", weight: 1 },
      "has-readme": { status: "pass", enforcement: null, policy: null, weight: null },
      "readme-titled": { status: "pass", enforcement: "enforced", policy: "baseline", weight: 2 },
    });
    // Enforced: license (critical, 10) fails, readme-titled (medium, 2) passes. 100 × 2 ÷ 12, an F.
    expect(plain.json.score).toMatchObject({ grade: "F", passedWeight: 2, failedWeight: 10, criticalFailures: 1, capped: false });
    expect(plain.json.score.score).toBeCloseTo(100 / 6, 10);
    expect(plain.code).toBe(1);

    const payments = await run(root, repo, "--attr", "team=payments");
    expect(payments.json.policies).toEqual(["baseline", "payments"]);
    expect(payments.rows["has-license"]).toBeUndefined();
    expect(payments.rows).toMatchObject({
      "has-notes": { status: "fail", enforcement: "enforced", policy: "payments", weight: 7 },
      "readme-titled": { status: "fail", enforcement: "advisory", policy: "payments" },
    });
    // The only enforced, conclusive result fails: a score of 0, not "unscored".
    expect(payments.json.score).toMatchObject({ score: 0, grade: "F", passedWeight: 0, failedWeight: 7 });

    // `--all-recipes`: the whole catalog, as if there were no policies.
    const everything = await run(root, repo, "--attr", "team=payments", "--all-recipes");
    expect(Object.values(everything.rows).map((row) => row.enforcement)).toEqual(["enforced", "enforced", "enforced", "enforced"]);
    expect(everything.rows["readme-titled"]?.status).toBe("pass");

    // `--recipe` asks for one recipe whether or not a policy applies it; no score for a part.
    const asked = await run(root, repo, "--attr", "team=payments", "--recipe", "has-license");
    expect(asked.rows["has-license"]).toMatchObject({ status: "fail", enforcement: null });
    expect(asked.json.score).toBeNull();
    expect(asked.code).toBe(1);
  });

  test("an advisory failure is shown and does not fail the command; no matching policy means nothing is evaluated", async () => {
    const root = controlRepo({
      ...recipes(),
      "policies/public.yml": policy(
        "public",
        0,
        "  selector:\n    attributes: { visibility: public }\n  recipes:\n    - { id: has-notes, enforcement: advisory }",
      ),
    });
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r\n" });

    const none = await lr(["run", "--repo", repo], root);
    expect(none.stdout).toContain("policies: none of them matches this repository");
    expect(none.stdout).toContain("Score: none");
    expect(none.code).toBe(0);

    const advisory = await lr(["run", "--repo", repo, "--attr", "visibility=public"], root);
    expect(advisory.stdout).toMatch(/FAIL\s+has-notes\s+Recipe has-notes {2}\(advisory\)/);
    expect(advisory.stdout).toContain("policies: public");
    expect(advisory.stdout).toContain("Score: none");
    expect(advisory.code).toBe(0);
  });

  test("the critical cap holds the grade, and lanterna-rubra.yml changes weights, bands and the cap", async () => {
    const files = {
      ...recipes(),
      // Nine passing recipes of weight 10 against one failing critical: 90, an A — but for the cap.
      ...Object.fromEntries(
        Array.from({ length: 9 }, (_, index) => [`recipes/ok-${index}.yml`, exists(`ok-${index}`, "README.md", "critical")]),
      ),
      "policies/all.yml": policy(
        "all",
        0,
        `  recipes:\n    - { id: has-license, enforcement: enforced }\n${Array.from({ length: 9 }, (_, index) => `    - { id: ok-${index}, enforcement: enforced }`).join("\n")}`,
      ),
    };
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r\n" });

    const capped = await run(controlRepo(files), repo);
    expect(capped.json.score).toMatchObject({ score: 90, grade: "C", capped: true, criticalFailures: 1 });
    const human = await lr(["run", "--repo", repo], controlRepo(files));
    expect(human.stdout).toContain("Score: 90 — grade C (held there by a failing critical recipe)");

    const config = (scoring: string) => ({
      ...files,
      "lanterna-rubra.yml": `apiVersion: lanterna-rubra/v1\nkind: Config\nscoring:\n${scoring}\n`,
    });
    expect((await run(controlRepo(config("  criticalCap: none")), repo)).json.score).toMatchObject({
      score: 90,
      grade: "A",
      capped: false,
    });
    expect((await run(controlRepo(config("  grades: { A: 95, B: 91, C: 60, D: 40 }\n  criticalCap: none")), repo)).json.score.grade).toBe(
      "C",
    );
    // A critical recipe that weighs nothing still counts as a critical failure.
    expect((await run(controlRepo(config("  weights: { critical: 0, high: 5 }")), repo)).json.score).toMatchObject({
      score: null,
      grade: null,
    });
  });
});

describe("exemptions", () => {
  test("an active exemption makes the result exempt and keeps what the recipe found; an expired one does nothing", async () => {
    const repo = tempDir("docs-site-");
    write(repo, { "README.md": "# r\n" });
    const name = repo.split("/").at(-1) as string;
    const files = (exemptions: Record<string, string>) => ({
      ...recipes(),
      "policies/all.yml": policy(
        "all",
        0,
        "  recipes:\n    - { id: has-license, enforcement: enforced }\n    - { id: has-readme, enforcement: enforced }",
      ),
      ...exemptions,
    });

    const active = controlRepo(
      files({
        "exemptions/docs.yml": [
          exemption(
            `  recipe: has-license\n  repos: ['local:${name}']\n  reason: Vendored code, licensed upstream.\n  ticket: PLAT-1\n  expires: ${day(30)}`,
          ),
          // Exempt, and passing all the same: the exemption can go.
          exemption(
            `  recipe: has-readme\n  repos: ['github:acme/docs-*', 'local:docs-site-*']\n  reason: Being rewritten.\n  expires: ${day(1)}`,
          ),
        ].join("---\n"),
      }),
    );
    const exempt = await run(active, repo);
    expect(exempt.rows).toMatchObject({
      "has-license": {
        status: "exempt",
        rawStatus: "fail",
        exemption: { reason: "Vendored code, licensed upstream.", ticket: "PLAT-1", expires: day(30) },
      },
      "has-readme": { status: "exempt", rawStatus: "pass" },
    });
    expect(exempt.json.summary).toMatchObject({ exempt: 2, fail: 0, pass: 0 });
    // Nothing conclusive is left that counts.
    expect(exempt.json.score).toMatchObject({ score: null, grade: null, enforced: { exempt: 2 } });
    expect(exempt.code).toBe(0);

    const human = await lr(["run", "--repo", repo], active);
    expect(human.stdout).toMatch(
      new RegExp(
        `exempt\\s+has-license.*\\n\\s+exempt until ${day(30)} \\(PLAT-1\\): Vendored code, licensed upstream\\.\\n\\s+still failing: `,
      ),
    );
    expect(human.stdout).toContain("it passes now — the exemption can be removed");
    expect(human.stdout).toContain("2 exempt");

    const expired = controlRepo(
      files({
        "exemptions/old.yml": exemption(
          `  recipe: has-license\n  repos: ['local:${name}']\n  reason: Was vendored.\n  expires: ${day(-1)}`,
        ),
      }),
    );
    const after = await run(expired, repo);
    expect(after.rows["has-license"]).toMatchObject({ status: "fail", exemption: null });
    expect(after.code).toBe(1);
    // An expired exemption is worth a warning, not an error.
    expect(after.json.policyIssues).toMatchObject([{ severity: "warning", code: "exemption_expired" }]);

    const permanent = controlRepo(
      files({
        "exemptions/forever.yml": exemption(
          "  recipe: has-license\n  repos:\n    attributes: { kind: fixture }\n  reason: Test data.\n  permanent: true",
        ),
      }),
    );
    expect((await run(permanent, repo)).rows["has-license"]?.status).toBe("fail");
    expect((await run(permanent, repo, "--attr", "kind=fixture")).rows["has-license"]).toMatchObject({
      status: "exempt",
      exemption: { permanent: true },
    });
  });
});

describe("lr validate with policies and exemptions", () => {
  test("reports every problem of every file in one run", async () => {
    const root = controlRepo({
      ...recipes(),
      "policies/a.yml": policy(
        "first",
        5,
        [
          "  recipes:",
          "    - { id: ghost, enforcement: enforced }",
          "    - { id: readme-titled, enforcement: enforced, params: { title: 7 } }",
          "    - { id: has-notes, enforcement: enforced, params: { anything: 1 } }",
          "    - { id: has-readme, enforcement: off }",
          "    - { id: has-license, enforcement: enforced }",
        ].join("\n"),
      ),
      "policies/b.yml": [
        policy("first", 6, "  recipes:\n    - { id: has-notes, enforcement: advisory }"),
        policy("second", 5, "  recipes:\n    - { id: has-license, enforcement: advisory }"),
        policy("Third", 1, "  recipes:\n    - { id: has-license, enforcement: sometimes, wieght: 3 }"),
      ].join("---\n"),
      "policies/c.yml": "apiVersion: lanterna-rubra/v1\nkind: Recipe\n",
      "exemptions/x.yml": [
        exemption(`  recipe: has-license\n  repos: ['github:acme/a']\n  expires: ${day(10)}`),
        exemption(`  recipe: has-license\n  repos: ['github:acme/b']\n  reason: Long.\n  expires: ${day(400)}`),
        exemption("  recipe: has-license\n  repos: ['github:acme/c']\n  reason: No end."),
        exemption("  recipe: has-license\n  repos: ['github:acme/d']\n  reason: When?\n  expires: next spring"),
        exemption(`  recipe: has-license\n  repos: {}\n  reason: Everyone.\n  expires: ${day(10)}`),
        exemption(`  recipe: has-readme\n  repos: ['github:acme/e']\n  reason: One.\n  expires: ${day(10)}`),
        exemption(`  recipe: has-readme\n  repos: ['GitHub:Acme/E']\n  reason: Two.\n  expires: ${day(20)}`),
        exemption(`  recipe: gone\n  repos: ['github:acme/f']\n  reason: Removed recipe.\n  expires: ${day(10)}`),
      ].join("---\n"),
    });
    const result = await lr(["validate"], root);
    expect(result.code).toBe(1);
    for (const expected of [
      'policies/a.yml: policy "first" names recipe "ghost", which is not in the catalog',
      'policies/a.yml: policy "first", recipe "readme-titled": invalid parameters — title:',
      'policies/a.yml: policy "first" gives parameters to recipe "has-notes", which takes none',
      'policies/a.yml: policy "first" applies recipe "readme-titled" and switches off "has-readme", which it depends on',
      'policies/b.yml: policy "first" is also defined in policies/a.yml',
      'policies/b.yml: policies "first" and "second" both have priority 5 and both mention recipe "has-license"; give one of them a higher priority',
      "policies/b.yml:22 metadata.name: must be lowercase letters, digits and dashes",
      "policies/b.yml:26 spec.recipes[0].wieght: unknown field",
      'policies/c.yml:2 kind: expected kind: Policy, got "Recipe"',
      "exemptions/x.yml:4 spec.reason:",
      `runs until ${day(400)}, 400 days from now; the longest allowed is 180 days (exemptions.maxDays)`,
      "exemptions/x.yml:16 spec.expires: required — an exemption ends on a date, unless it says permanent: true",
      'exemptions/x.yml:23 spec.expires: "next spring" is not a date; write it as YYYY-MM-DD',
      "exemptions/x.yml:31 spec.repos: a selector needs at least one attribute",
      'exemptions/x.yml: recipe "has-readme" is exempted twice for the same repositories',
    ]) {
      expect(result.stderr).toContain(expected);
    }
    expect(result.stderr).toMatch(/warning\s+exemptions\/x\.yml: the exemption is for recipe "gone", which is not in the catalog/);
    expect(result.stderr).toMatch(/spec\.recipes\[0\]\.enforcement: .*"off"\|"advisory"\|"enforced"/);

    // The longest an exemption may run is a setting.
    write(root, { "lanterna-rubra.yml": "apiVersion: lanterna-rubra/v1\nkind: Config\nexemptions:\n  maxDays: 500\n" });
    expect((await lr(["validate"], root)).stderr).not.toContain("the longest allowed");
  });

  test("a valid set is counted; a local recipe that no policy mentions is a warning", async () => {
    const root = controlRepo({
      ...recipes(),
      "policies/all.yml": policy(
        "all",
        0,
        "  recipes:\n    - { id: readme-titled, enforcement: enforced, params: { title: '^# ' } }\n    - { id: has-license, enforcement: advisory, fix: { mode: auto } }",
      ),
      "exemptions/one.yml": exemption(
        `  recipe: has-license\n  repos: ['github:acme/docs-*']\n  reason: Fine.\n  expires: ${day(30)}`,
        "docs-license",
      ),
    });
    const result = await lr(["validate"], root);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`Valid. 4 recipes in ${root}; 1 policy, 1 exemption, 2 warnings.`);
    // CMD4: auto mode for a recipe that has no fix opens nothing, and whoever wrote it should know.
    expect(result.stderr).toMatch(
      /warning\s+policies\/all\.yml: policy "all" sets fix mode auto for recipe "has-license", which has no fix: nothing will be opened for it/,
    );
    // `has-readme` is not mentioned either, but an applied recipe depends on it: that is not an oversight.
    expect(result.stderr).toMatch(/warning\s+recipes\/has-notes\.yml: no policy mentions recipe "has-notes"/);
    expect(result.stderr).not.toContain('"has-readme"');

    const json = (await lr(["validate", "--format", "json"], root)).json();
    expect(json.implicitPolicy).toBe(false);
    expect(json.policies).toEqual([
      {
        name: "all",
        priority: 0,
        file: "policies/all.yml",
        selector: {},
        recipes: [
          { id: "readme-titled", enforcement: "enforced", params: { title: "^# " }, weight: null, fixMode: "manual" },
          { id: "has-license", enforcement: "advisory", params: null, weight: null, fixMode: "auto" },
        ],
      },
    ]);
    expect(json.exemptions).toMatchObject([
      { id: "docs-license", recipe: "has-license", repos: ["github:acme/docs-*"], expires: day(30), permanent: false },
    ]);
  });
});

describe("recipes from a package the control repo names", () => {
  const PACK = "node_modules/@acme/recipes-docs";
  const named = (...packages: string[]) =>
    `apiVersion: lanterna-rubra/v1\nkind: Config\ncatalog:\n  packages: ${JSON.stringify(packages)}\n`;
  const withPackage = () =>
    controlRepo({
      "lanterna-rubra.yml": named("@acme/recipes-docs"),
      "package.json": JSON.stringify({ dependencies: { "@acme/recipes-docs": "^1.0.0" } }),
      "recipes/has-license.yml": exists("has-license", "LICENSE", "critical"),
      [`${PACK}/package.json`]: JSON.stringify({ name: "@acme/recipes-docs", version: "1.2.0" }),
      [`${PACK}/recipes/docs-readme-exists.yml`]: exists("docs-readme-exists", "README.md"),
      [`${PACK}/recipes/docs-changelog-exists/recipe.ts`]:
        'export default { id: "docs-changelog-exists", version: "1.0.0", title: "t", description: "d", severity: "low", inputs: ["content"], async check(ctx) { return (await ctx.files.exists("CHANGELOG.md")) ? { status: "pass" } : { status: "fail", message: "missing" }; } };\n',
    });

  test("lr validate counts them and says where each comes from; a name that is not a dependency is refused", async () => {
    const root = withPackage();
    const text = await lr(["validate"], root);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(`1 recipe in ${root}, 2 from the package @acme/recipes-docs@1.2.0;`);

    const json = (await lr(["validate", "--format", "json"], root)).json();
    expect(json.valid).toBe(true);
    const listed = json.recipes as Array<Record<string, unknown>>;
    expect(listed.map((item) => [item.id, item.origin, item.package, item.file])).toEqual([
      // A package's recipe has the namespace of its package before the id its package wrote.
      [
        "docs.docs-changelog-exists",
        "package",
        { name: "@acme/recipes-docs", version: "1.2.0", namespace: "docs" },
        "@acme/recipes-docs/recipes/docs-changelog-exists/recipe.ts",
      ],
      [
        "docs.docs-readme-exists",
        "package",
        { name: "@acme/recipes-docs", version: "1.2.0", namespace: "docs" },
        "@acme/recipes-docs/recipes/docs-readme-exists.yml",
      ],
      ["has-license", "local", null, "recipes/has-license.yml"],
    ]);
    expect(json.namespace).toBeNull();

    write(root, { "lanterna-rubra.yml": named("@acme/recipes-docs", "recipes-elsewhere") });
    const refused = await lr(["validate"], root);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('catalog.packages: "recipes-elsewhere" is not a dependency in package.json');
  });

  test("lr run applies none of them without policies, and those a policy names once there is one", async () => {
    const root = withPackage();
    const repo = tempDir("lr-repo-");
    write(repo, { LICENSE: "MIT", "CHANGELOG.md": "# Changes\n" });

    const implicit = await run(root, repo);
    expect(Object.keys(implicit.rows)).toEqual(["has-license"]);

    write(root, {
      "policies/baseline.yml": policy(
        "baseline",
        0,
        "  recipes:\n    - { id: has-license, enforcement: enforced }\n    - { id: docs.docs-readme-exists, enforcement: enforced }\n    - { id: docs.docs-changelog-exists, enforcement: advisory }",
      ),
    });
    const applied = await run(root, repo);
    expect(Object.fromEntries(Object.values(applied.rows).map((row) => [row.recipeId, `${row.status} ${row.enforcement}`]))).toEqual({
      "docs.docs-changelog-exists": "pass advisory",
      "docs.docs-readme-exists": "fail enforced",
      "has-license": "pass enforced",
    });
  });

  test("part of a package, and a namespace the control repo gives it", async () => {
    const root = withPackage();
    const entry = (fields: string) =>
      `apiVersion: lanterna-rubra/v1\nkind: Config\ncatalog:\n  packages:\n    - name: "@acme/recipes-docs"\n${fields}`;
    const ids = async () =>
      ((await lr(["validate", "--format", "json"], root)).json().recipes as Array<{ id: string }>).map((item) => item.id);

    write(root, { "lanterna-rubra.yml": entry("      include: [docs-readme-exists]\n") });
    expect(await ids()).toEqual(["docs.docs-readme-exists", "has-license"]);

    write(root, { "lanterna-rubra.yml": entry('      exclude: ["docs-readme-*"]\n      as: writing\n') });
    expect(await ids()).toEqual(["has-license", "writing.docs-changelog-exists"]);

    // A policy that names what was left out names a recipe the catalog does not have.
    write(root, {
      "policies/baseline.yml": policy("baseline", 0, "  recipes:\n    - { id: writing.docs-readme-exists, enforcement: enforced }"),
    });
    const left = await lr(["validate"], root);
    expect(left.code).toBe(1);
    expect(left.stderr).toContain("writing.docs-readme-exists");

    write(root, { "lanterna-rubra.yml": entry("      include: [docs-readme-exists]\n      exclude: [docs-changelog-exists]\n") });
    const both = await lr(["validate"], root);
    expect(both.code).toBe(1);
    expect(both.stderr).toContain("has both include and exclude");

    write(root, { "lanterna-rubra.yml": entry("      include: [readme-exists]\n") });
    const slipped = await lr(["validate"], root);
    expect(slipped.code).toBe(1);
    expect(slipped.stderr).toContain(
      'catalog.packages: include of "@acme/recipes-docs" names "readme-exists", and the package has no such recipe. It has: docs-changelog-exists, docs-readme-exists.',
    );
  });
});

describe("lr init and lr policy new", () => {
  test("a new control repo has a baseline policy that applies the recipes of the packages it starts with", async () => {
    const root = tempDir("lr-init-");
    expect((await lr(["init"], root)).code).toBe(0);
    const baseline = readFileSync(join(root, "policies/baseline.yml"), "utf8");
    expect(baseline).toContain("name: baseline");
    // A package's recipe applies only where a policy names it: all of them are named.
    expect(baseline.match(/^ {6}enforcement: enforced$/gm)).toHaveLength(14);
    expect(baseline).toMatch(/- id: docs\.docs-readme-exists\n\s+enforcement: enforced/);
    expect(baseline).toMatch(/- id: settings\.settings-default-branch-protected\n\s+enforcement: enforced/);
    expect(baseline).toMatch(/- id: changelog-exists\n\s+enforcement: advisory/);
  });

  test("a new recipe joins the baseline policy as advisory, and the file keeps its comments", async () => {
    const root = tempDir("lr-init-");
    await lr(["init"], root);
    const created = await lr(["recipe", "new", "has-owner", "--yaml"], root);
    expect(created.stdout).toContain("Added to policies/baseline.yml as advisory");
    const baseline = readFileSync(join(root, "policies/baseline.yml"), "utf8");
    expect(baseline).toMatch(/- id: has-owner\n\s+enforcement: advisory\n$/);
    expect(baseline).toContain("# A policy says which recipes apply to which repositories");
    expect(baseline).toContain("#   exclude:");
    // Nothing is left unapplied, so validation has nothing to warn about.
    linkSdk(root);
    installStarterPackages(root);
    const validated = await lr(["validate"], root);
    expect(validated.stderr).toBe("");
    expect(validated.code).toBe(0);

    // Without a baseline file, the hint says how to apply it; without any policy, that it applies everywhere.
    const other = controlRepo({
      ...recipes(),
      "policies/strict.yml": policy("strict", 0, "  recipes:\n    - { id: has-license, enforcement: enforced }"),
    });
    expect((await lr(["recipe", "new", "has-owner", "--yaml"], other)).stdout).toContain("lr policy new <name> --recipe has-owner");
    expect((await lr(["recipe", "new", "has-owner", "--yaml"], controlRepo(recipes()))).stdout).toContain("enforced on every repository");
  });

  test("lr policy new takes the recipes nobody mentions, above every other policy; it refuses what would not validate", async () => {
    const root = controlRepo({
      ...recipes(),
      "policies/base.yml": policy("base", 20, "  recipes:\n    - { id: has-license, enforcement: enforced }"),
    });
    const created = await lr(["policy", "new", "rollout"], root);
    expect(created.code).toBe(0);
    expect(created.stdout).toContain("Created policy rollout (priority 30,");
    const text = readFileSync(join(root, "policies/rollout.yml"), "utf8");
    expect(text).toMatch(/- id: has-notes\n\s+enforcement: advisory/);
    expect(text).not.toContain("- id: has-license");
    expect((await lr(["validate"], root)).code).toBe(0);

    const chosen = await lr(["policy", "new", "strict", "--recipe", "has-notes", "--enforcement", "enforced", "--priority", "99"], root);
    expect(chosen.code).toBe(0);
    expect(readFileSync(join(root, "policies/strict.yml"), "utf8")).toMatch(/priority: 99[\s\S]*- id: has-notes\n\s+enforcement: enforced/);

    expect((await lr(["policy", "new", "rollout"], root)).stderr).toContain("policies/rollout.yml already exists");
    expect((await lr(["policy", "new", "Bad_Name"], root)).code).toBe(3);
    expect((await lr(["policy", "new", "x", "--recipe", "ghost"], root)).stderr).toContain('Unknown recipe "ghost"');
    expect((await lr(["policy", "new", "x", "--enforcement", "off"], root)).stderr).toContain("--enforcement must be advisory or enforced");
    expect(existsSync(join(root, "policies/x.yml"))).toBe(false);
  });
});
