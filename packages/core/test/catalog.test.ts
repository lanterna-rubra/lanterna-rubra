import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  type CatalogPackageRequest,
  defineRecipe,
  evaluateRepository,
  implicitlyApplied,
  loadCatalog,
  MemoryContent,
  packageNamespace,
  pass,
  qualifyRecipe,
  type Recipe,
  releaseOf,
  resolveCatalogPackages,
  splitRecipeId,
} from "../src/index.ts";
import { repo } from "./helpers.ts";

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

  test("without a control repo there is no recipe: the engine ships none of its own", async () => {
    const catalog = await loadCatalog();
    expect(catalog.recipes).toEqual([]);
    expect(catalog.entries).toEqual([]);
    expect(catalog.issues).toEqual([]);
  });
});

describe("recipes from packages", () => {
  let root: string;
  const write = async (path: string, text: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  const installed = (name: string, version: string, files: Record<string, string>) =>
    Promise.all([
      write(`node_modules/${name}/package.json`, JSON.stringify({ name, version })),
      ...Object.entries(files).map(([path, text]) => write(`node_modules/${name}/${path}`, text)),
    ]);
  const named = async (...names: CatalogPackageRequest[]) => {
    const found = await resolveCatalogPackages(root, names);
    expect(found.issues).toEqual([]);
    return found.packages;
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lr-packages-"));
    await write(
      "package.json",
      JSON.stringify({
        dependencies: {
          "@acme/recipes-node": "^2.0.0",
          "recipes-node": "1.0.0",
          "recipes-docker": "1.0.0",
          "recipes-clash": "1.0.0",
          "no-recipes": "1.0.0",
          "123": "1.0.0",
        },
        devDependencies: {
          "recipes-shadowed": "1.0.0",
          "recipes-templates": "1.0.0",
          "not-installed": "1.0.0",
        },
      }),
    );
    await write("recipes/own.yml", "id: own\n");
    await write("recipes/node-engines-set.yml", "id: node-engines-set\n");
    await installed("@acme/recipes-node", "2.3.1", {
      "recipes/node-lockfile-committed.yml": "id: node-lockfile-committed\n",
      "recipes/node-engines-set.yml": "id: node-engines-set\n",
      // It names the recipe beside it as its package does, in `dependsOn` and when it asks for its result.
      "recipes/node-version-pinned/recipe.ts": codeRecipe("node-version-pinned", 'dependsOn: ["node-lockfile-committed"],').replace(
        "check: async (ctx) => (",
        'check: async (ctx) => (ctx.dep("node-lockfile-committed").status !== "pass" ? fail({ message: "no lockfile" }) : ',
      ),
      "recipes/node-version-pinned/recipe.test.ts": "throw new Error('tests are not recipes');",
      "recipes/node-version-pinned/fixtures/repo/recipe.ts": "throw new Error('fixtures are not recipes');",
      "templates/nvmrc.hbs": "22\n",
    });
    await installed("recipes-docker", "1.0.0", {
      "recipes/docker-base-pinned.yml": "id: docker-base-pinned\n",
      "templates/dockerignore.hbs": "x\n",
    });
    await installed("recipes-clash", "1.0.0", { "recipes/again.yml": "id: docker-base-pinned\n", "templates/nvmrc.hbs": "20\n" });
    await installed("recipes-templates", "1.0.0", { "recipes/t.yml": "id: templated\n", "templates/readme.md.hbs": "mine\n" });
    await installed("recipes-unnamed", "1.0.0", { "recipes/unnamed.yml": "id: unnamed\n" });
    await installed("no-recipes", "1.0.0", { "index.js": "export {};" });
    await installed("recipes-node", "1.0.0", { "recipes/node-lockfile-committed.yml": "id: node-lockfile-committed\n" });
    await installed("123", "1.0.0", { "recipes/numbered.yml": "id: numbered\n" });
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("a named package is found where it is installed, at the version that is installed", async () => {
    expect(await named("recipes-docker", "@acme/recipes-node")).toEqual([
      { name: "@acme/recipes-node", version: "2.3.1", root: join(root, "node_modules", "@acme", "recipes-node"), namespace: "node" },
      { name: "recipes-docker", version: "1.0.0", root: join(root, "node_modules", "recipes-docker"), namespace: "docker" },
    ]);
    expect(await resolveCatalogPackages(root, [])).toEqual({ packages: [], issues: [] });
  });

  test("a name that is not a dependency, not installed, or not a package of recipes is refused, each for its reason", async () => {
    const found = await resolveCatalogPackages(root, ["recipes-unnamed", "not-installed", "no-recipes", "../outside", "recipes-docker"]);
    expect(found.packages.map((item) => item.name)).toEqual(["recipes-docker"]);
    expect(found.issues.every((issue) => issue.severity === "error" && issue.code === "package_unavailable")).toBe(true);
    expect(found.issues.map((issue) => issue.message)).toEqual([
      'catalog.packages: "../outside" is not the name of a package',
      'catalog.packages: "no-recipes" has no recipes: a package of recipes keeps them under recipes/, as a control repo does.',
      'catalog.packages: "not-installed" is not installed. Run "bun install" in the control repo.',
      'catalog.packages: "recipes-unnamed" is not a dependency in package.json. Run "bun add recipes-unnamed" and commit package.json and the lockfile.',
    ]);
  });

  test("a package written for other versions of the recipe SDK is refused, and told which way to look", async () => {
    const other = await mkdtemp(join(tmpdir(), "lr-packages-sdk-"));
    try {
      const states: Record<string, string | undefined> = {
        "for-this": "^0.4.0",
        "for-a-span": ">=0.3.0 <1",
        "for-the-last": "^0.3.0",
        "for-the-next": "^0.5.0 || ^0.6.0",
        "for-none": "not a range",
        "says-nothing": undefined,
      };
      await mkdir(other, { recursive: true });
      await writeFile(
        join(other, "package.json"),
        JSON.stringify({ dependencies: Object.fromEntries(Object.keys(states).map((name) => [name, "1.0.0"])) }),
      );
      for (const [name, sdk] of Object.entries(states)) {
        await mkdir(join(other, "node_modules", name, "recipes"), { recursive: true });
        await writeFile(
          join(other, "node_modules", name, "package.json"),
          JSON.stringify({ name, version: "1.2.0", ...(sdk === undefined ? {} : { peerDependencies: { "@lanterna-rubra/sdk": sdk } }) }),
        );
        await writeFile(join(other, "node_modules", name, "recipes", `${name}.yml`), `id: ${name}\n`);
      }
      const found = await resolveCatalogPackages(other, Object.keys(states), { engine: "0.4.0" });
      expect(found.packages.map((item) => [item.name, item.sdk])).toEqual([
        ["for-a-span", ">=0.3.0 <1"],
        ["for-none", undefined],
        ["for-this", "^0.4.0"],
        ["says-nothing", undefined],
      ]);
      expect(found.issues.map((issue) => [issue.severity, issue.code, issue.message])).toEqual([
        // Text that names no version says nothing, whatever the runtime's parser makes of it.
        [
          "warning",
          "package_engine_unstated",
          'catalog.packages: "for-none" does not say which versions of the recipe SDK it works with (peerDependencies["@lanterna-rubra/sdk"] in its package.json), so that is not checked.',
        ],
        [
          "error",
          "package_incompatible",
          'catalog.packages: "for-the-last" 1.2.0 was written for @lanterna-rubra/sdk ^0.3.0, and this is 0.4.0. Look for a newer version of "for-the-last", one that names 0.4.0: bun update for-the-last.',
        ],
        [
          "error",
          "package_incompatible",
          'catalog.packages: "for-the-next" 1.2.0 was written for @lanterna-rubra/sdk ^0.5.0 || ^0.6.0, and this is 0.4.0. Look for an older version of "for-the-next", one that names 0.4.0 — or upgrade this installation.',
        ],
        [
          "warning",
          "package_engine_unstated",
          'catalog.packages: "says-nothing" does not say which versions of the recipe SDK it works with (peerDependencies["@lanterna-rubra/sdk"] in its package.json), so that is not checked.',
        ],
      ]);
      // A version on the way to a release is held to what the release will be.
      expect(["0.4.0", "0.4.0-rc.1", "0.4.0+build.7", "0.4.0-rc.1+build", `0.4.0${"+".repeat(50_000)}`].map(releaseOf)).toEqual(
        Array.from({ length: 5 }, () => "0.4.0"),
      );
      const early = await resolveCatalogPackages(other, ["for-this", "for-the-last"], { engine: "0.4.0-rc.1" });
      expect(early.packages.map((item) => item.name)).toEqual(["for-this"]);
      // Whoever does not say which engine is asking is not checking.
      expect((await resolveCatalogPackages(other, Object.keys(states))).issues).toEqual([]);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  test("its recipes enter the catalog under its namespace, with where they came from; what is installed and not named does not", async () => {
    const catalog = await loadCatalog({ root, compileYaml, packages: await named("@acme/recipes-node", "recipes-docker") });
    // The control repo has a recipe of the id a package's recipe was written with: they are two recipes, and nothing is said.
    expect(catalog.issues).toEqual([]);
    const node = { name: "@acme/recipes-node", version: "2.3.1", namespace: "node" };
    expect(
      catalog.entries
        .map((entry) => [entry.recipe.id, entry.origin, entry.package ?? null, entry.kind, entry.file])
        .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    ).toEqual([
      [
        "docker.docker-base-pinned",
        "package",
        { name: "recipes-docker", version: "1.0.0", namespace: "docker" },
        "yaml",
        "recipes-docker/recipes/docker-base-pinned.yml",
      ],
      ["node-engines-set", "local", null, "yaml", "recipes/node-engines-set.yml"],
      ["node.node-engines-set", "package", node, "yaml", "@acme/recipes-node/recipes/node-engines-set.yml"],
      ["node.node-lockfile-committed", "package", node, "yaml", "@acme/recipes-node/recipes/node-lockfile-committed.yml"],
      ["node.node-version-pinned", "package", node, "code", "@acme/recipes-node/recipes/node-version-pinned/recipe.ts"],
      ["own", "local", null, "yaml", "recipes/own.yml"],
    ]);
    // A package's code recipe is bundled and carries what runs, like the organization's own: as its package wrote it.
    const pinned = catalog.entries.find((entry) => entry.recipe.id === "node.node-version-pinned");
    expect(pinned?.source).toContain('"node-version-pinned"');
    expect(pinned?.digest).toMatch(/^[0-9a-f]{64}$/);
    // What it depends on is the recipe of its own package, by the id the catalog has for it.
    expect(pinned?.recipe.dependsOn).toEqual(["node.node-lockfile-committed"]);
    // Without policies, everything but a package's recipes applies.
    expect(implicitlyApplied(catalog.entries.map((entry) => ({ id: entry.recipe.id, origin: entry.origin })))).toEqual([
      "node-engines-set",
      "own",
    ]);
  });

  test("a package's recipe runs under its qualified id, and reads the result of the recipe beside it by that recipe's own id", async () => {
    const catalog = await loadCatalog({ root, compileYaml, packages: await named("@acme/recipes-node") });
    const report = await evaluateRepository({
      recipes: catalog.recipes,
      content: new MemoryContent({ "README.md": "x" }),
      repo,
      select: ["node.node-version-pinned"],
    });
    expect(report.outcomes.map((outcome) => `${outcome.recipeId}:${outcome.status}`)).toEqual([
      "node.node-lockfile-committed:pass",
      "node.node-version-pinned:pass",
    ]);
  });

  test("the same id in two packages is two recipes", async () => {
    const two = await loadCatalog({ root, compileYaml, packages: await named("recipes-docker", "recipes-clash") });
    expect(two.issues.filter((issue) => issue.code === "duplicate_id")).toEqual([]);
    expect(two.recipes.map((item) => item.id)).toEqual(expect.arrayContaining(["clash.docker-base-pinned", "docker.docker-base-pinned"]));
  });

  test("the namespace comes from the package's name, and the control repo may give another", async () => {
    expect(
      ["@acme/recipes-node", "recipes-docker", "lanterna-rubra-recipes-go", "@acme/Standards.Java", "plain", "123", "@acme/recipes-"].map(
        packageNamespace,
      ),
    ).toEqual(["node", "docker", "go", "standards-java", "plain", undefined, undefined]);
    expect(splitRecipeId("node.lockfile-committed")).toEqual({ namespace: "node", local: "lockfile-committed" });
    expect(splitRecipeId("lockfile-committed")).toEqual({ local: "lockfile-committed" });

    // Two packages whose names give one namespace would give two recipes one id.
    const clash = await resolveCatalogPackages(root, ["recipes-node", "@acme/recipes-node"]);
    expect(clash.packages.map((item) => item.name)).toEqual(["@acme/recipes-node"]);
    expect(clash.issues.map((issue) => [issue.severity, issue.code, issue.message])).toEqual([
      [
        "error",
        "package_namespace",
        'catalog.packages: "@acme/recipes-node" and "recipes-node" both give their recipes the namespace "node". Give one of them another: { name: "recipes-node", as: <namespace> }.',
      ],
    ]);
    // The control repo says which is which, and the two then stand side by side.
    const both = await named("@acme/recipes-node", { name: "recipes-node", as: "plain-node" });
    expect(both.map((item) => [item.name, item.namespace])).toEqual([
      ["@acme/recipes-node", "node"],
      ["recipes-node", "plain-node"],
    ]);
    const catalog = await loadCatalog({ root, compileYaml, packages: both });
    expect(catalog.issues).toEqual([]);
    expect(catalog.recipes.map((item) => item.id)).toEqual(
      expect.arrayContaining(["node.node-lockfile-committed", "plain-node.node-lockfile-committed"]),
    );

    // A name that gives no namespace needs one, and what is given must be one.
    const unnamed = await resolveCatalogPackages(root, ["123", { name: "recipes-docker", as: "Docker.One" }]);
    expect(unnamed.packages).toEqual([]);
    expect(unnamed.issues.map((issue) => [issue.code, issue.message])).toEqual([
      [
        "package_namespace",
        'catalog.packages: nothing in the name "123" can be the namespace of its recipes. Give it one: { name: "123", as: <namespace> }.',
      ],
      [
        "package_namespace",
        'catalog.packages: "recipes-docker" is given the namespace "Docker.One", which is not one: lowercase letters, digits and dashes.',
      ],
    ]);
    expect((await named({ name: "123", as: "numbered" })).map((item) => item.namespace)).toEqual(["numbered"]);
  });

  test("part of a package: the recipes a control repo lets in, or those it leaves out, by their own ids", async () => {
    const ids = async (request: CatalogPackageRequest) =>
      (await loadCatalog({ root: undefined, cacheDir: join(root, "cache"), compileYaml, packages: await named(request) })).entries
        .map((entry) => entry.recipe.id)
        .sort();
    expect(await ids("@acme/recipes-node")).toEqual(["node.node-engines-set", "node.node-lockfile-committed", "node.node-version-pinned"]);
    expect(await ids({ name: "@acme/recipes-node", include: ["node-lockfile-committed", "node-version-*"] })).toEqual([
      "node.node-lockfile-committed",
      "node.node-version-pinned",
    ]);
    expect(await ids({ name: "@acme/recipes-node", exclude: ["node-version-pinned", "node-engines-set"] })).toEqual([
      "node.node-lockfile-committed",
    ]);

    // What a recipe that entered depends on was left out: the build says who left it out.
    const orphaned = await loadCatalog({
      root: undefined,
      cacheDir: join(root, "cache"),
      compileYaml,
      packages: await named({ name: "@acme/recipes-node", exclude: ["node-lockfile-*"] }),
    });
    expect(orphaned.issues.map((issue) => [issue.severity, issue.code, issue.recipeId, issue.message])).toEqual([
      [
        "error",
        "unknown_dependency",
        "node.node-version-pinned",
        'Recipe "node.node-version-pinned" depends on "node.node-lockfile-committed", which catalog.packages leaves out of "@acme/recipes-node". Let it in, or leave out "node.node-version-pinned" as well.',
      ],
    ]);
    expect(orphaned.recipes.map((item) => item.id)).toEqual(["node.node-engines-set"]);

    // A pattern that matches nothing of the package is a slip of the hand, and names what there is.
    const slipped = await loadCatalog({
      root: undefined,
      cacheDir: join(root, "cache"),
      compileYaml,
      packages: await named({ name: "recipes-docker", include: ["docker-base-pinned", "node.docker-base-pinned", "docker-*-signed"] }),
    });
    expect(slipped.issues.map((issue) => [issue.code, issue.message])).toEqual([
      [
        "package_part",
        'catalog.packages: include of "recipes-docker" names "node.docker-base-pinned", and the package has no such recipe. It has: docker-base-pinned.',
      ],
      [
        "package_part",
        'catalog.packages: include of "recipes-docker" names "docker-*-signed", and the package has no such recipe. It has: docker-base-pinned.',
      ],
    ]);

    // Both at once say two things.
    const both = await resolveCatalogPackages(root, [{ name: "recipes-docker", include: ["a"], exclude: ["b"] }]);
    expect(both.packages).toEqual([]);
    expect(both.issues.map((issue) => [issue.code, issue.message])).toEqual([
      [
        "package_part",
        'catalog.packages: "recipes-docker" has both include and exclude. Name the recipes that enter the catalog, or those that stay out.',
      ],
    ]);
  });

  test("a qualified recipe is the recipe its package wrote, under another name", async () => {
    const calls: string[] = [];
    const written = defineRecipe({
      id: "second",
      version: "1.0.0",
      title: "t",
      description: "d",
      severity: "low",
      dependsOn: ["first", "other.thing"],
      appliesTo: (ctx) => ctx.dep("first").status === "pass",
      check: (ctx) => {
        calls.push(ctx.dep("first").status, ctx.dep("other.thing").status);
        return pass();
      },
      fix: () => ({ title: "t", body: "b" }),
    });
    const qualified = qualifyRecipe(written, "pack");
    expect([qualified.id, qualified.dependsOn, qualified.title, qualified.fix !== undefined]).toEqual([
      "pack.second",
      ["pack.first", "other.thing"],
      "t",
      true,
    ]);
    // What the catalog asks of it by qualified ids, it asks of its context by its own.
    const asked: string[] = [];
    const ctx = { dep: (id: string) => (asked.push(id), { status: "pass" as const, data: undefined }) };
    expect(await (qualified.appliesTo as (ctx: unknown) => unknown)(ctx)).toBe(true);
    await qualified.check(ctx as never);
    expect(asked).toEqual(["pack.first", "pack.first", "other.thing"]);
    expect(calls).toEqual(["pass", "pass"]);
    // The recipe as written is untouched.
    expect([written.id, written.dependsOn]).toEqual(["second", ["first", "other.thing"]]);
  });

  test("a template of one name in two packages is an error", async () => {
    const two = await loadCatalog({ root, compileYaml, packages: await named("@acme/recipes-node", "recipes-clash", "recipes-docker") });
    expect(two.issues.filter((issue) => issue.code === "duplicate_template").map((issue) => [issue.file, issue.message])).toEqual([
      [
        "recipes-clash/templates/nvmrc.hbs",
        'Template "nvmrc.hbs" of the package recipes-clash is also a template of the package @acme/recipes-node',
      ],
    ]);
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
