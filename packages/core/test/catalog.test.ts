import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { defineRecipe, evaluateRepository, loadCatalog, MemoryContent, pass, type Recipe } from "../src/index.ts";
import { recipe, repo } from "./helpers.ts";

const modelPath = join(import.meta.dir, "..", "src", "model", "index.ts");

/** A code recipe as an organization would write it, importing the SDK from its own location. */
const codeRecipe = (id: string, body = "") => `
import { defineRecipe, pass, fail } from ${JSON.stringify(modelPath)};
export default defineRecipe({
  id: ${JSON.stringify(id)},
  version: "1.0.0",
  title: "Recipe ${id}",
  description: "d",
  severity: "low",
  ${body}
  check: async (ctx) => ((await ctx.files.exists("README.md")) ? pass() : fail({ message: "no readme" })),
});
`;

// Stand-in for the declarative compiler, which is injected and lives in another package.
const compileYaml = (text: string, _file: string): Recipe => {
  const id = /id:\s*(\S+)/.exec(text)?.[1];
  if (!id) throw new Error("not a recipe document");
  return defineRecipe({ id, version: "1.0.0", title: id, description: "d", severity: "low", check: () => pass() });
};

describe("loadCatalog", () => {
  let root: string;
  const write = async (path: string, text: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lr-catalog-"));
    await write("recipes/top-level.ts", codeRecipe("top-level"));
    await write("recipes/in-folder/recipe.ts", `${codeRecipe("in-folder", 'dependsOn: ["top-level"],')}\nimport "./helper.ts";`);
    await write("recipes/in-folder/helper.ts", "export const helper = 1;");
    await write("recipes/in-folder/recipe.test.ts", "throw new Error('tests are not recipes');");
    await write("recipes/in-folder/fixtures/repo/recipe.ts", "throw new Error('fixtures are not recipes');");
    await write("recipes/in-folder/fixtures/repo/config.yml", "id: not-a-recipe");
    await write("recipes/declared.yml", "id: declared\n");
    await write("recipes/broken-syntax.ts", "export default defineRecipe({ id: ");
    await write("recipes/no-default.ts", "export const nope = 1;");
    await write("recipes/bad-manifest.ts", codeRecipe("bad-manifest").replace('"low"', '"urgent"'));
    await write("recipes/not-yaml-recipe.yml", "something: else\n");
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("loads code and YAML recipes, bundled, and isolates the ones that fail", async () => {
    const catalog = await loadCatalog({ root, compileYaml });
    expect(catalog.recipes.map((r) => r.id)).toEqual(["declared", "in-folder", "top-level"]);
    expect(catalog.entries.map((e) => [e.recipe.id, e.kind, e.file])).toEqual([
      ["declared", "yaml", "recipes/declared.yml"],
      ["in-folder", "code", "recipes/in-folder/recipe.ts"],
      ["top-level", "code", "recipes/top-level.ts"],
    ]);
    for (const entry of catalog.entries) expect(entry.digest).toMatch(/^[0-9a-f]{64}$/);

    const failures = catalog.issues.filter((issue) => issue.code === "load_failed");
    expect(failures.map((issue) => issue.file).sort()).toEqual([
      "recipes/bad-manifest.ts",
      "recipes/broken-syntax.ts",
      "recipes/no-default.ts",
      "recipes/not-yaml-recipe.yml",
    ]);
    const messageFor = (file: string) => failures.find((issue) => issue.file === file)?.message ?? "";
    expect(messageFor("recipes/no-default.ts")).toMatch(/no default export/);
    expect(messageFor("recipes/bad-manifest.ts")).toMatch(/field "severity"/);
    expect(messageFor("recipes/broken-syntax.ts")).toMatch(/could not bundle/);
  });

  test("recipes are loaded from the bundle, not from the source", async () => {
    const cacheDir = join(root, "cache");
    const catalog = await loadCatalog({ root, compileYaml, cacheDir });
    const entry = catalog.entries.find((e) => e.recipe.id === "top-level");
    expect(await Bun.file(join(cacheDir, `${entry?.digest}.mjs`)).exists()).toBe(true);
    // The loaded recipe is runnable.
    const report = await evaluateRepository({ recipes: catalog.recipes, content: new MemoryContent({ "README.md": "x" }), repo });
    expect(report.outcomes.map((o) => `${o.recipeId}:${o.status}`)).toEqual(["declared:pass", "top-level:pass", "in-folder:pass"]);
  });

  test("a local recipe shadows a standard one with the same id, with a warning", async () => {
    const catalog = await loadCatalog({ root, compileYaml, standard: [recipe("declared"), recipe("builtin")] });
    expect(catalog.entries.find((e) => e.recipe.id === "declared")?.origin).toBe("local");
    expect(catalog.entries.find((e) => e.recipe.id === "builtin")?.origin).toBe("standard");
    expect(catalog.issues.find((issue) => issue.code === "shadows_standard")?.message).toBe(
      'recipes/declared.yml replaces the standard recipe "declared"',
    );
  });

  test("works without a control repo: the standard catalog alone", async () => {
    const catalog = await loadCatalog({ standard: [recipe("builtin")] });
    expect(catalog.recipes.map((r) => r.id)).toEqual(["builtin"]);
    expect(catalog.issues).toEqual([]);
  });
});

describe("catalog validation", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lr-catalog-bad-"));
    const write = async (path: string, text: string) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    };
    await write("recipes/dup-one.ts", codeRecipe("same-id"));
    await write("recipes/dup-two.ts", codeRecipe("same-id"));
    await write("recipes/orphan.ts", codeRecipe("orphan", 'dependsOn: ["ghost"],'));
    await write("recipes/orphan-child.ts", codeRecipe("orphan-child", 'dependsOn: ["orphan"],'));
    await write("recipes/cycle-a.ts", codeRecipe("cycle-a", 'dependsOn: ["cycle-b"],'));
    await write("recipes/cycle-b.ts", codeRecipe("cycle-b", 'dependsOn: ["cycle-c"],'));
    await write("recipes/cycle-c.ts", codeRecipe("cycle-c", 'dependsOn: ["cycle-a"],'));
    await write(
      "recipes/needs-param.ts",
      codeRecipe(
        "needs-param",
        'params: { safeParse: (v) => (v && v.owner ? { success: true, data: v } : { success: false, error: { issues: [{ path: ["owner"], message: "Required" }] } }) },',
      ),
    );
    await write("recipes/healthy.ts", codeRecipe("healthy"));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("reports every structural problem precisely, in one pass", async () => {
    const catalog = await loadCatalog({ root });
    const messages = catalog.issues.map((issue) => `${issue.code}: ${issue.message}`);
    expect(messages).toContain('duplicate_id: Recipe id "same-id" is defined in both recipes/dup-one.ts and recipes/dup-two.ts');
    expect(messages).toContain('unknown_dependency: Recipe "orphan" depends on "ghost", which is not in the catalog');
    expect(messages).toContain("dependency_cycle: Dependency cycle: cycle-a → cycle-b → cycle-c → cycle-a");
    expect(messages.find((m) => m.startsWith("invalid_param_defaults"))).toMatch(
      /Recipe "needs-param" cannot run with its default parameters \(owner: Required\)/,
    );
    // Broken recipes, and what depends on them, are left out; the rest still runs.
    expect(catalog.recipes.map((r) => r.id)).toEqual(["healthy"]);
  });
});
