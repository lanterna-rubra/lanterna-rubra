/**
 * Recipes from packages a control repo names: what enters the catalog and what does not, where a
 * recipe is said to come from, that nothing of a package applies before a policy names it, and
 * what a new version of a package re-evaluates. The tests build on one another.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryProvider } from "@lanterna-rubra/core";
import { activeCatalogVersionId, loadCatalogVersion } from "@lanterna-rubra/store";

import { buildCatalog } from "../src/catalog/catalog-build.ts";
import type { ControlSource } from "../src/deps.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";
import { ENGINE_VERSION } from "../src/version.ts";
import { createApp } from "./app.ts";
import { API_TOKEN } from "./support.ts";

const recipe = (id: string, check: string) => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ${id}
  version: 1.0.0
  title: ${id}
  description: ${id}.
  severity: medium
spec:
  check:
    ${check}
`;
const codeRecipe = (id: string, file: string) => `export default {
  id: ${JSON.stringify(id)},
  version: "1.0.0",
  title: ${JSON.stringify(id)},
  description: "d",
  severity: "low",
  inputs: ["content"],
  async check(ctx) {
    return (await ctx.files.exists(${JSON.stringify(file)})) ? { status: "pass" } : { status: "fail", message: "missing" };
  },
};
`;
const policy = (recipes: string[]) =>
  `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: baseline\n  priority: 0\nspec:\n  recipes:\n${recipes.map((id) => `    - { id: ${id}, enforcement: enforced }`).join("\n")}\n`;
const config = (...packages: Array<string | Record<string, unknown>>) => configYaml(`catalog:\n  packages: ${JSON.stringify(packages)}\n`);
const manifest = (version: string, extra: Record<string, string> = {}) =>
  `${JSON.stringify({ name: "control", private: true, dependencies: { "@acme/recipes-docs": version, "recipes-unnamed": "1.0.0", ...extra } })}\n`;
const DOCS = "node_modules/@acme/recipes-docs";

describe("recipes from packages named in the control repo", () => {
  let control: string;
  let installation: TestInstallation;

  const pairs = async () =>
    (
      await installation.db
        .selectFrom("result_state")
        .innerJoin("repository", "repository.id", "result_state.repository_id")
        .select(["repository.name", "recipe_id", "effective_status", "enforcement"])
        .orderBy("repository.name")
        .orderBy("recipe_id")
        .execute()
    ).map((row) => `${row.name}/${row.recipe_id} ${row.effective_status} ${row.enforcement ?? "-"}`);
  const recipes = async () => {
    const app = createApp({ db: installation.db, log: installation.log, api: { tokens: [{ name: "test", token: API_TOKEN }] } });
    const response = await app.request("/api/v1/recipes", { headers: { authorization: `Bearer ${API_TOKEN}` } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };
    return body.items.map((item) => [item.id, item.active, item.origin, item.package, item.kind, item.file]);
  };
  const stored = async () => {
    const id = await activeCatalogVersionId(installation.db);
    const version = await loadCatalogVersion(installation.db, id as number);
    if (!version) throw new Error("no active catalog version");
    return version;
  };

  beforeAll(async () => {
    const provider = new MemoryProvider("acme", {
      repositories: [
        { name: "api", files: { "README.md": "# api\n", LICENSE: "MIT" } },
        { name: "web", files: { LICENSE: "MIT", "CHANGELOG.md": "# Changes\n" } },
      ],
    });
    control = await writeControlRepo({
      "lanterna-rubra.yml": config("@acme/recipes-docs"),
      "package.json": manifest("1.2.0"),
      "recipes/has-license.yml": recipe("has-license", "fileExists: LICENSE"),
      "templates/docs-readme.md.hbs": "# ours\n",
      // What an install puts there: the directory control source uses the directory as it is.
      [`${DOCS}/package.json`]: `${JSON.stringify({ name: "@acme/recipes-docs", version: "1.2.0" })}\n`,
      [`${DOCS}/recipes/docs-readme-exists.yml`]: recipe("docs-readme-exists", "fileExists: README.md"),
      [`${DOCS}/recipes/docs-changelog-exists/recipe.ts`]: codeRecipe("docs-changelog-exists", "CHANGELOG.md"),
      [`${DOCS}/recipes/docs-changelog-exists/recipe.test.ts`]: "throw new Error('a test is not a recipe');\n",
      [`${DOCS}/templates/docs-readme.md.hbs`]: "# theirs\n",
      [`${DOCS}/templates/changelog.md.hbs`]: "# Changelog\n",
      // Installed, a dependency, and not named: it contributes nothing.
      "node_modules/recipes-unnamed/package.json": `${JSON.stringify({ name: "recipes-unnamed", version: "1.0.0" })}\n`,
      "node_modules/recipes-unnamed/recipes/unnamed.yml": recipe("unnamed", "fileExists: NOTHING"),
    });
    installation = await testInstallation({ control, kit: providerKit({ main: provider }) });
  }, 120_000);
  afterAll(async () => {
    await installation.close();
    await rm(control, { recursive: true, force: true });
  });

  test("a named package's recipes are in the catalog with their package; without policies none of them is applied", async () => {
    const run = await installation.run();
    expect([run.status, run.error]).toEqual(["completed", null]);
    expect(await recipes()).toEqual([
      // A package's recipe has the namespace of its package before the id its package wrote.
      [
        "docs.docs-changelog-exists",
        true,
        "package",
        { name: "@acme/recipes-docs", version: "1.2.0" },
        "code",
        "@acme/recipes-docs/recipes/docs-changelog-exists/recipe.ts",
      ],
      [
        "docs.docs-readme-exists",
        true,
        "package",
        { name: "@acme/recipes-docs", version: "1.2.0" },
        "yaml",
        "@acme/recipes-docs/recipes/docs-readme-exists.yml",
      ],
      ["has-license", true, "local", null, "yaml", "recipes/has-license.yml"],
    ]);
    // The implicit policy is the control repo's own recipes.
    expect(await pairs()).toEqual(["api/has-license pass enforced", "web/has-license pass enforced"]);

    const version = await stored();
    expect(version.recipes.map((item) => [item.id, item.origin, item.package ?? null])).toEqual([
      ["docs.docs-changelog-exists", "package", { name: "@acme/recipes-docs", version: "1.2.0" }],
      ["docs.docs-readme-exists", "package", { name: "@acme/recipes-docs", version: "1.2.0" }],
      ["has-license", "local", null],
    ]);
    // A package's code recipe is stored as what runs, like the organization's own.
    expect(version.recipes.find((item) => item.id === "docs.docs-changelog-exists")?.source).toContain("CHANGELOG.md");
    // The package's templates, and over them the control repo's own of the same name.
    expect(version.templates).toEqual({ "changelog.md.hbs": "# Changelog\n", "docs-readme.md.hbs": "# ours\n" });
  }, 60_000);

  test("a policy that names a package's recipes applies them, declarative and code alike", async () => {
    await updateControlRepo(control, {
      "policies/baseline.yml": policy(["has-license", "docs.docs-readme-exists", "docs.docs-changelog-exists"]),
    });
    const run = await installation.run();
    expect(run.status).toBe("completed");
    // The code recipe ran in a recipe process, which knows it by the id the catalog gives it.
    expect(await pairs()).toEqual([
      "api/docs.docs-changelog-exists fail enforced",
      "api/docs.docs-readme-exists pass enforced",
      "api/has-license pass enforced",
      "web/docs.docs-changelog-exists pass enforced",
      "web/docs.docs-readme-exists fail enforced",
      "web/has-license pass enforced",
    ]);
    // The API takes the id as the catalog has it, dot and all.
    const app = createApp({ db: installation.db, log: installation.log, api: { tokens: [{ name: "test", token: API_TOKEN }] } });
    const one = await app.request("/api/v1/recipes/docs.docs-readme-exists", { headers: { authorization: `Bearer ${API_TOKEN}` } });
    expect(one.status).toBe(200);
    expect(await one.json()).toMatchObject({ id: "docs.docs-readme-exists", package: { name: "@acme/recipes-docs" } });
    const results = await app.request("/api/v1/recipes/docs.docs-readme-exists/results", {
      headers: { authorization: `Bearer ${API_TOKEN}` },
    });
    expect(results.status).toBe(200);
    expect(((await results.json()) as { items: unknown[] }).items).toHaveLength(2);
  }, 60_000);

  test("a new version of the package that changes no recipe re-evaluates nothing, and is the version shown", async () => {
    const before = await activeCatalogVersionId(installation.db);
    await updateControlRepo(control, {
      "package.json": manifest("1.3.0"),
      [`${DOCS}/package.json`]: `${JSON.stringify({ name: "@acme/recipes-docs", version: "1.3.0" })}\n`,
    });
    const run = await installation.run();
    expect(run.status).toBe("completed");
    expect(await activeCatalogVersionId(installation.db)).not.toBe(before);
    expect((run.health as { pairs: unknown }).pairs).toEqual({ total: 6, stale: 0, carriedForward: 6, retired: 0 });
    expect((await recipes()).map((item) => [item[0], item[3]])).toEqual([
      ["docs.docs-changelog-exists", { name: "@acme/recipes-docs", version: "1.3.0" }],
      ["docs.docs-readme-exists", { name: "@acme/recipes-docs", version: "1.3.0" }],
      ["has-license", null],
    ]);
  }, 60_000);

  test("a new version that changes one recipe re-evaluates that recipe and no other", async () => {
    await updateControlRepo(control, {
      "package.json": manifest("1.4.0"),
      [`${DOCS}/package.json`]: `${JSON.stringify({ name: "@acme/recipes-docs", version: "1.4.0" })}\n`,
      [`${DOCS}/recipes/docs-readme-exists.yml`]: recipe("docs-readme-exists", 'fileExists: "{README.md,LICENSE}"'),
    });
    const run = await installation.run();
    expect(run.status).toBe("completed");
    expect((run.health as { pairs: unknown }).pairs).toEqual({ total: 6, stale: 2, carriedForward: 4, retired: 0 });
    expect((await pairs()).filter((pair) => pair.includes("docs-readme-exists"))).toEqual([
      "api/docs.docs-readme-exists pass enforced",
      "web/docs.docs-readme-exists pass enforced",
    ]);
  }, 60_000);

  test("a name that is not a dependency, or a namespace two packages share, fails the build and leaves the results as they were", async () => {
    const snapshot = await pairs();
    const active = await activeCatalogVersionId(installation.db);

    await updateControlRepo(control, { "lanterna-rubra.yml": config("@acme/recipes-docs", "recipes-elsewhere") });
    let run = await installation.run();
    expect(run.status).toBe("failed");
    expect(run.stage).toBe("catalog");
    expect(run.error).toContain('catalog.packages: "recipes-elsewhere" is not a dependency in package.json');

    // Two packages whose names give one namespace would give two recipes one id.
    await updateControlRepo(control, {
      "lanterna-rubra.yml": config("@acme/recipes-docs", "recipes-docs"),
      "package.json": manifest("1.4.0", { "recipes-docs": "1.0.0" }),
      "node_modules/recipes-docs/package.json": `${JSON.stringify({ name: "recipes-docs", version: "1.0.0" })}\n`,
      // The file of the other package, to the letter: under another namespace it is another recipe.
      "node_modules/recipes-docs/recipes/docs-readme-exists.yml": recipe("docs-readme-exists", 'fileExists: "{README.md,LICENSE}"'),
    });
    run = await installation.run();
    expect(run.status).toBe("failed");
    expect(run.stage).toBe("catalog");
    expect(run.error).toContain('catalog.packages: "@acme/recipes-docs" and "recipes-docs" both give their recipes the namespace "docs"');
    expect(await pairs()).toEqual(snapshot);
    expect(await activeCatalogVersionId(installation.db)).toBe(active);

    // A package that says it was written for another version of the recipe SDK: refused before
    // any of its recipes is loaded, with the way to look for one that fits.
    const docs = (sdk: string) =>
      `${JSON.stringify({ name: "@acme/recipes-docs", version: "1.5.0", peerDependencies: { "@lanterna-rubra/sdk": sdk } })}\n`;
    await updateControlRepo(control, {
      "lanterna-rubra.yml": config("@acme/recipes-docs"),
      "package.json": manifest("1.5.0", { "recipes-docs": "1.0.0" }),
      [`${DOCS}/package.json`]: docs("^0.0.1"),
    });
    run = await installation.run();
    expect([run.status, run.stage]).toEqual(["failed", "catalog"]);
    expect(run.error).toBe(
      `catalog.packages: "@acme/recipes-docs" 1.5.0 was written for @lanterna-rubra/sdk ^0.0.1, and this is ${ENGINE_VERSION}. Look for a newer version of "@acme/recipes-docs", one that names ${ENGINE_VERSION}: bun update @acme/recipes-docs.`,
    );
    expect(await pairs()).toEqual(snapshot);
    expect(await activeCatalogVersionId(installation.db)).toBe(active);

    // One that names this version is taken; so is one that says nothing, as before.
    await updateControlRepo(control, { "package.json": manifest("1.5.1"), [`${DOCS}/package.json`]: docs(`^${ENGINE_VERSION}`) });
    expect((await installation.run()).status).toBe("completed");
    await updateControlRepo(control, {
      "package.json": manifest("1.5.2"),
      [`${DOCS}/package.json`]: `${JSON.stringify({ name: "@acme/recipes-docs", version: "1.5.2" })}\n`,
    });
    expect((await installation.run()).status).toBe("completed");
  }, 60_000);

  test("part of a package: what is left out leaves the catalog, and its results with it; a second package of one file stands beside the first", async () => {
    await updateControlRepo(control, {
      "lanterna-rubra.yml": config({ name: "@acme/recipes-docs", exclude: ["docs-changelog-*"] }, { name: "recipes-docs", as: "docs-two" }),
      "package.json": manifest("1.5.2", { "recipes-docs": "1.0.0" }),
      "policies/baseline.yml": policy(["has-license", "docs.docs-readme-exists", "docs-two.docs-readme-exists"]),
    });
    const run = await installation.run();
    expect([run.status, run.error]).toEqual(["completed", null]);
    expect(
      (await recipes()).filter((item) => item[1] === true).map((item) => [item[0], (item[3] as { name: string } | null)?.name ?? null]),
    ).toEqual([
      ["docs-two.docs-readme-exists", "recipes-docs"],
      ["docs.docs-readme-exists", "@acme/recipes-docs"],
      ["has-license", null],
    ]);
    // Two recipes of one file, each stored and evaluated as itself.
    const version = await stored();
    const [first, second] = ["docs.docs-readme-exists", "docs-two.docs-readme-exists"].map((id) =>
      version.recipes.find((item) => item.id === id),
    );
    expect(first?.source).toBe(second?.source as string);
    expect(first?.digest).not.toBe(second?.digest);
    expect(await pairs()).toEqual([
      "api/docs-two.docs-readme-exists pass enforced",
      "api/docs.docs-readme-exists pass enforced",
      "api/has-license pass enforced",
      "web/docs-two.docs-readme-exists pass enforced",
      "web/docs.docs-readme-exists pass enforced",
      "web/has-license pass enforced",
    ]);

    // A policy that names what the control repo left out names a recipe the catalog does not have.
    await updateControlRepo(control, { "policies/baseline.yml": policy(["has-license", "docs.docs-changelog-exists"]) });
    const refused = await installation.run();
    expect([refused.status, refused.stage]).toEqual(["failed", "catalog"]);
    expect(refused.error).toContain('names recipe "docs.docs-changelog-exists", which is not in the catalog');
  }, 60_000);

  test("a control repo that is fetched has its packages installed from its lockfile, and their recipes loaded from there", async () => {
    // The way production takes: nothing is installed until the build installs it, exactly as
    // the lockfile says. The package comes from a directory, so that no registry is needed.
    const files: Record<string, string> = {
      "lanterna-rubra.yml": config("recipes-vendored"),
      "package.json": `${JSON.stringify({ name: "control", private: true, dependencies: { "recipes-vendored": "file:./vendor/recipes-vendored" } })}\n`,
      "recipes/has-license.yml": recipe("has-license", "fileExists: LICENSE"),
      "vendor/recipes-vendored/package.json": `${JSON.stringify({ name: "recipes-vendored", version: "0.9.0" })}\n`,
      "vendor/recipes-vendored/recipes/vendored-readme-exists.yml": recipe("vendored-readme-exists", "fileExists: README.md"),
      "vendor/recipes-vendored/recipes/vendored-changelog-exists/recipe.ts": codeRecipe("vendored-changelog-exists", "CHANGELOG.md"),
      "vendor/recipes-vendored/templates/vendored.hbs": "from the package\n",
    };
    const scratch = await mkdtemp(join(tmpdir(), "lr-packages-lock-"));
    try {
      await updateControlRepo(scratch, files);
      const install = Bun.spawnSync([process.execPath, "install", "--ignore-scripts"], {
        cwd: scratch,
        env: { ...process.env, BUN_BE_BUN: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(install.exitCode, install.stderr.toString()).toBe(0);
      files["bun.lock"] = await readFile(join(scratch, "bun.lock"), "utf8");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    const source: ControlSource = {
      describe: () => "a fetched control repo",
      resolve: async () => ({
        key: "fetched:1",
        commit: "0123456789abcdef0123456789abcdef01234567",
        preinstalled: false,
        fetch: async (directory) => {
          await updateControlRepo(directory, files);
          return directory;
        },
      }),
    };
    const built = await buildCatalog(installation.deps, source);
    expect(built.built).toBe(true);
    const version = await loadCatalogVersion(installation.db, built.id);
    expect(version?.recipes.map((item) => [item.id, item.origin, item.package ?? null, item.kind])).toEqual([
      ["has-license", "local", null, "yaml"],
      ["vendored.vendored-changelog-exists", "package", { name: "recipes-vendored", version: "0.9.0" }, "code"],
      ["vendored.vendored-readme-exists", "package", { name: "recipes-vendored", version: "0.9.0" }, "yaml"],
    ]);
    expect(version?.templates).toEqual({ "vendored.hbs": "from the package\n" });
  }, 120_000);
});
