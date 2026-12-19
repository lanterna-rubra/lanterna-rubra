/**
 * `lr` in a package of recipes: what others install and name in their control repo. The package
 * is made with `lr init --package`, worked on with the commands a control repo is worked on
 * with, and then named by a control repo — the whole way from one to the other.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { VERSION } from "../src/version.ts";
import { controlRepo, linkSdk, lr, tempDir, write } from "./helpers.ts";

const NAME = "@acme/recipes-node";
const policy = (body: string) =>
  `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: baseline\n  priority: 0\nspec:\n${body}\n`;

async function newPackage(): Promise<string> {
  const root = join(tempDir("lr-package-"), "recipes-node");
  const made = await lr(["init", "--package", "--name", NAME, root], tempDir());
  expect(made.code, made.stderr).toBe(0);
  linkSdk(root);
  return root;
}
const manifest = (root: string) => JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
const setManifest = (root: string, change: (data: Record<string, unknown>) => void) => {
  const data = manifest(root);
  change(data);
  writeFileSync(join(root, "package.json"), JSON.stringify(data, null, 2));
};

describe("lr init --package", () => {
  test("makes a package that says what it is, publishes its recipes, and passes its own test and validation", async () => {
    const root = await newPackage();
    expect(manifest(root)).toMatchObject({
      name: NAME,
      version: "0.1.0",
      "lanterna-rubra": { kind: "recipes" },
      files: ["recipes", "templates"],
      peerDependencies: { "@lanterna-rubra/sdk": expect.any(String) },
    });
    // No configuration and no policies: those are an organization's.
    expect(existsSync(join(root, "lanterna-rubra.yml"))).toBe(false);
    expect(existsSync(join(root, "policies"))).toBe(false);
    // What it scaffolds begins with what the package is about: ids and templates share their names.
    expect(existsSync(join(root, "recipes/node-changelog-exists/recipe.yml"))).toBe(true);
    expect(existsSync(join(root, "templates/node-changelog.md.hbs"))).toBe(true);

    const tests = await lr(["test"], root);
    expect(tests.code, tests.stderr).toBe(0);
    const valid = await lr(["validate"], root);
    expect(valid.code, valid.stderr).toBe(0);
    expect(valid.stdout).toBe(`Valid. 1 recipe in the package ${NAME}@0.1.0.`);
    const json = (await lr(["validate", "--format", "json"], root)).json();
    expect([json.kind, json.valid, json.controlRepo]).toEqual(["package", true, root]);
  }, 60_000);

  test("refuses a name nothing can be published under, and --name without --package", async () => {
    const cwd = tempDir();
    const bad = await lr(["init", "--package", "--name", "Recipes Node", "x"], cwd);
    expect(bad.code).toBe(3);
    expect(bad.stderr).toContain('"Recipes Node" is not a name a package can be published under');
    const stray = await lr(["init", "--name", NAME, "y"], cwd);
    expect(stray.code).toBe(3);
    expect(stray.stderr).toContain("--name names a package of recipes: use it with --package");
    expect(existsSync(join(cwd, "x"))).toBe(false);
    expect(existsSync(join(cwd, "y"))).toBe(false);
  });
});

describe("working in a package of recipes", () => {
  test("lr recipe new adds a recipe that passes, touches no policy, and uses the package's template", async () => {
    const root = await newPackage();
    for (const [id, flags] of [
      ["node-engines-set", ["--yaml"]],
      ["node-version-pinned", []],
    ] as const) {
      const made = await lr(["recipe", "new", id, ...flags], root);
      expect(made.code, made.stderr).toBe(0);
      expect(made.stdout).toContain("It is part of the package from its next version.");
    }
    expect(readFileSync(join(root, "recipes/node-engines-set/recipe.yml"), "utf8")).toContain("template: node-changelog.md.hbs");
    expect(readFileSync(join(root, "recipes/node-version-pinned/recipe.ts"), "utf8")).toContain('render("node-changelog.md.hbs"');
    expect(existsSync(join(root, "policies"))).toBe(false);
    expect(existsSync(join(root, "templates/changelog.md.hbs"))).toBe(false);

    expect((await lr(["test"], root)).code).toBe(0);
    expect((await lr(["test", "node-engines-set"], root)).code).toBe(0);
    const valid = await lr(["validate"], root);
    expect(valid.code, valid.stderr).toBe(0);
    expect(valid.stdout).toBe(`Valid. 3 recipes in the package ${NAME}@0.1.0.`);
  }, 90_000);

  test("lr run and lr fix evaluate a checkout with the package's recipes, and no others", async () => {
    const root = await newPackage();
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# repo\n" });
    const run = await lr(["run", "--repo", repo, "--format", "json"], root);
    expect(run.code).toBe(1);
    const results = run.json().results as Array<{ recipeId: string; status: string; enforcement: string }>;
    expect(results.map((row) => [row.recipeId, row.status, row.enforcement])).toEqual([["node-changelog-exists", "fail", "enforced"]]);

    const fix = await lr(["fix", "--repo", repo, "--recipe", "node-changelog-exists"], root);
    expect(fix.code, fix.stderr).toBe(0);
    expect(fix.stdout).toContain("+++ b/CHANGELOG.md");
  }, 60_000);

  test("it is found from a directory inside it, and with the SDK installed in a workspace above it", async () => {
    const workspace = tempDir("lr-library-");
    const root = join(workspace, "packs", "node");
    expect((await lr(["init", "--package", "--name", NAME, root], workspace)).code).toBe(0);
    // Nothing installed anywhere: the test command says what is missing, not that there is no root.
    const missing = await lr(["test"], join(root, "recipes"));
    expect(missing.code).toBe(3);
    expect(missing.stderr).toContain(`The recipe SDK is not installed in ${root}`);
    linkSdk(workspace);
    expect((await lr(["test"], join(root, "recipes", "node-changelog-exists"))).code).toBe(0);
    expect((await lr(["validate"], join(root, "templates"))).stdout).toBe(`Valid. 1 recipe in the package ${NAME}@0.1.0.`);
  }, 60_000);

  test("lr validate says what would make the package useless to whoever names it", async () => {
    const root = await newPackage();
    setManifest(root, (data) => {
      data.name = "Recipes Node";
      delete data.version;
      data.files = ["./recipes/node-changelog-exists/recipe.yml", "dist"];
    });
    write(root, { "policies/baseline.yml": policy("  recipes:\n    - { id: node-changelog-exists, enforcement: enforced }") });
    const result = await lr(["validate", "--format", "json"], root);
    expect(result.code).toBe(1);
    const issues = (result.json().issues as Array<{ severity: string; code: string; message: string }>).filter(
      (issue) => issue.code === "invalid_package",
    );
    expect(issues.map((issue) => `${issue.severity}: ${issue.message}`)).toEqual([
      'error: package.json: "name" must be the name the package is published under, for example "@your-scope/recipes-node"',
      'error: package.json: "version" is missing',
      'error: package.json: "files" leaves out templates/, so the fixes of the published package would find no templates',
      "warning: policies/: a package of recipes has no policies; they are read from a control repo only",
    ]);
    // The policy that lies there is not read: nothing of it is reported, and nothing is applied by it.
    expect(result.json().policies).toEqual([]);

    // Names the product has: whoever names the package would have their build fail on them.
    const taken = await newPackage();
    write(taken, {
      "templates/readme.md.hbs": "# {{repo.name}}\n",
      "recipes/readme-exists.yml": [
        "apiVersion: lanterna-rubra/v1",
        "kind: Recipe",
        "metadata: { id: readme-exists, version: 1.0.0, title: Has a readme, description: Why., severity: low, category: documentation }",
        "spec:",
        "  check: { fileExists: README.md }",
        "",
      ].join("\n"),
    });
    const clash = await lr(["validate", "--format", "json"], taken);
    expect(clash.code).toBe(1);
    expect(
      (clash.json().issues as Array<{ severity: string; code: string; message: string }>)
        .filter((issue) => issue.severity === "error")
        .map((issue) => `${issue.code}: ${issue.message}`)
        .sort(),
    ).toEqual([
      'duplicate_template: templates/readme.md.hbs: "readme.md.hbs" is a template of the standard catalog, and a package may not replace it. Give it a name of its own.',
      'shadows_standard: Recipe id "readme-exists" in recipes/readme-exists.yml is the id of a standard recipe, and a package may not replace one. Give it an id of its own.',
    ]);

    const empty = await newPackage();
    setManifest(empty, (data) => {
      data.files = ["templates"];
    });
    const refused = await lr(["validate"], empty);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('package.json: "files" leaves out recipes/, so the published package would have no recipes');
  }, 60_000);

  test("what only a control repo has is refused, with the reason", async () => {
    const root = await newPackage();
    const refused = await lr(["policy", "new", "tier-1", "--recipe", "node-changelog-exists"], root);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain(`${root} is a package of recipes, and this needs a control repo`);

    const nowhere = await lr(["validate"], tempDir());
    expect(nowhere.code).toBe(3);
    expect(nowhere.stderr).toContain("Not inside a control repo or a package of recipes");
    // A package.json alone does not make a directory a package of recipes.
    const plain = tempDir();
    write(plain, { "package.json": JSON.stringify({ name: "plain", version: "1.0.0" }), "recipes/x.yml": "x: 1\n" });
    expect((await lr(["test"], plain)).code).toBe(3);
  });
});

describe("from a package to the control repo that names it", () => {
  test("a package made with lr init --package is installed, named, validated, applied by a policy, and its fix renders its template", async () => {
    const pack = await newPackage();
    const root = controlRepo({
      "lanterna-rubra.yml": `apiVersion: lanterna-rubra/v1\nkind: Config\ncatalog:\n  packages: ["${NAME}"]\n`,
      "package.json": JSON.stringify({ dependencies: { [NAME]: "^0.1.0" } }),
      "policies/baseline.yml": policy("  recipes:\n    - { id: node-changelog-exists, enforcement: enforced, fix: { mode: manual } }"),
    });
    // What an install does: the package as it is published — its recipes and its templates.
    const installed = join(root, "node_modules", "@acme", "recipes-node");
    mkdirSync(installed, { recursive: true });
    for (const entry of ["package.json", "recipes", "templates"]) cpSync(join(pack, entry), join(installed, entry), { recursive: true });

    const valid = await lr(["validate", "--format", "json"], root);
    expect(valid.code, valid.stderr).toBe(0);
    const recipe = (valid.json().recipes as Array<Record<string, unknown>>).find((item) => item.id === "node-changelog-exists");
    expect([recipe?.origin, recipe?.package, recipe?.file]).toEqual([
      "package",
      { name: NAME, version: "0.1.0" },
      `${NAME}/recipes/node-changelog-exists/recipe.yml`,
    ]);

    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# repo\n" });
    const run = await lr(["run", "--repo", repo, "--no-standard", "--format", "json"], root);
    expect((run.json().results as Array<{ recipeId: string; status: string }>).map((row) => `${row.recipeId} ${row.status}`)).toEqual([
      "node-changelog-exists fail",
    ]);
    const fix = await lr(["fix", "--repo", repo, "--recipe", "node-changelog-exists", "--no-standard"], root);
    expect(fix.code, fix.stderr).toBe(0);
    expect(fix.stdout).toContain("+++ b/CHANGELOG.md");
    expect(fix.stdout).toContain("+# Changelog");

    // The package says which versions of the recipe SDK it works with, and this one is among them.
    const stated = manifest(installed).peerDependencies as Record<string, string>;
    expect(stated["@lanterna-rubra/sdk"]).toBe(`^${VERSION}`);

    // A template the package's fix renders and the package did not bring: found here, where the
    // package is named, and not on the first night a fix is asked for.
    const templates = readdirSync(join(installed, "templates"));
    expect(templates.length).toBe(1);
    const template = templates[0] as string;
    const kept = readFileSync(join(installed, "templates", template), "utf8");
    rmSync(join(installed, "templates", template));
    const missing = await lr(["validate"], root);
    expect(missing.code).toBe(1);
    expect(missing.stderr + missing.stdout).toContain(
      `${NAME}/recipes/node-changelog-exists/recipe.yml: the fix renders template "${template}", which is in neither the templates/ of the package ${NAME} nor those of this control repo`,
    );
    // The control repo's own template of that name serves the package's fix, as it does on the server.
    write(root, { [`templates/${template}`]: kept });
    expect((await lr(["validate"], root)).code).toBe(0);

    // A package written for another version of the recipe SDK is refused here as it is by a build.
    setManifest(installed, (data) => {
      data.peerDependencies = { "@lanterna-rubra/sdk": "^99.0.0" };
    });
    const other = await lr(["validate"], root);
    expect(other.code).toBe(1);
    expect(other.stderr + other.stdout).toContain(
      `catalog.packages: "${NAME}" 0.1.0 was written for @lanterna-rubra/sdk ^99.0.0, and this is ${VERSION}. Look for an older version of "${NAME}", one that names ${VERSION} — or upgrade this installation.`,
    );
    // One that says nothing is remarked on, and let in.
    setManifest(installed, (data) => {
      delete data.peerDependencies;
    });
    const unstated = await lr(["validate"], root);
    expect(unstated.code).toBe(0);
    expect(unstated.stderr + unstated.stdout).toContain(`"${NAME}" does not say which versions of the recipe SDK it works with`);
  }, 90_000);

  test("lr validate, in a package, remarks on a statement of SDK versions that is missing or leaves this lr out", async () => {
    const pack = await newPackage();
    expect((await lr(["validate"], pack)).code).toBe(0);
    setManifest(pack, (data) => {
      data.peerDependencies = { "@lanterna-rubra/sdk": "^99.0.0" };
    });
    const other = await lr(["validate"], pack);
    expect(other.code).toBe(0);
    expect(other.stderr + other.stdout).toContain(
      `warning  package.json: the package says it works with @lanterna-rubra/sdk ^99.0.0, which leaves out this lr (${VERSION}): an installation at this version would refuse it`,
    );
    setManifest(pack, (data) => {
      delete data.peerDependencies;
    });
    const unstated = await lr(["validate"], pack);
    expect(unstated.code).toBe(0);
    expect(unstated.stderr + unstated.stdout).toContain(
      `warning  package.json: "peerDependencies" does not name @lanterna-rubra/sdk: say which versions of the recipe SDK the package works with, for example "^${VERSION}"`,
    );
  }, 90_000);
});
