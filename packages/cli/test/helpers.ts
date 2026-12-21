import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { Recipe } from "@lanterna-rubra/sdk";
import { standardRecipes } from "@lanterna-rubra/standard-catalog";

import { type Io, main } from "../src/index.ts";
import { SDK_RANGE, STARTER_PACKAGES } from "../src/scaffold.ts";

export const SDK_DIR = resolve(import.meta.dir, "../../sdk");

export function tempDir(prefix = "lr-test-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** What `bun install` does in a real control repo, without the network: make the SDK resolvable. */
export function linkSdk(root: string): void {
  mkdirSync(join(root, "node_modules", "@lanterna-rubra"), { recursive: true });
  symlinkSync(SDK_DIR, join(root, "node_modules", "@lanterna-rubra", "sdk"), "dir");
}

/**
 * The package of recipes these tests run with, where a test needs recipes that do real work:
 * `lr` has none of its own. It is laid out as any package of recipes is.
 */
export const TEST_RECIPES = "@lanterna-rubra/standard-catalog";
/** The namespace its name gives its recipes, and one of them as a catalog names it. */
export const TEST_NAMESPACE = "standard-catalog";
export const testId = (id: string): string => `${TEST_NAMESPACE}.${id}`;
const TEST_RECIPES_DIR = resolve(import.meta.dir, "../../standard-catalog");

/** Adds dependencies to a control repo's package.json, creating it if there is none. */
function depend(root: string, dependencies: Record<string, string>): void {
  const file = join(root, "package.json");
  const manifest = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { name: "control", private: true };
  manifest.dependencies = { ...manifest.dependencies, ...dependencies };
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * A control repo that names the tests' package of recipes, as installed, with a policy that
 * applies every one of them to every repository: a package's recipe applies only where a
 * policy names it. `own` are ids of the control repo's own recipes, which the policy applies too.
 */
export function controlRepoWithTestRecipes(files: Record<string, string> = {}, own: string[] = []): string {
  const root = controlRepo({
    "lanterna-rubra.yml": `apiVersion: lanterna-rubra/v1\nkind: Config\ncatalog:\n  packages:\n    - "${TEST_RECIPES}"\n`,
    "policies/test-recipes.yml": `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: test-recipes\n  priority: 0\nspec:\n  recipes:\n${[
      ...standardRecipes.map((recipe) => testId(recipe.id)),
      ...own,
    ]
      .map((id) => `    - id: ${id}\n      enforcement: enforced\n`)
      .join("")}`,
    ...files,
  });
  depend(root, { [TEST_RECIPES]: "*" });
  symlinkSync(TEST_RECIPES_DIR, join(root, "node_modules", "@lanterna-rubra", "standard-catalog"), "dir");
  return root;
}

/**
 * The recipes the product carried until 0.4, and the recipe of the community library that
 * took the place of each in 0.5, as the library's 0.1 named it: the table of docs/upgrading.md,
 * which a test holds to this one. Since its 0.2 the library's ids no longer begin with the
 * subject of their package (`sinceNamespaces`).
 */
export const COUNTERPARTS: Readonly<Record<string, string>> = {
  "ci-workflow-exists": "contents-ci-pipeline-exists",
  "gitignore-exists": "contents-gitignore-exists",
  "no-large-binaries": "contents-no-large-files",
  "license-exists": "docs-license-exists",
  "readme-exists": "docs-readme-exists",
  "security-policy-exists": "docs-security-policy-exists",
  "codeowners-exists": "ownership-codeowners-exists",
  "codeowners-members-valid": "ownership-codeowners-owners-exist",
  "codeowners-syntax-valid": "ownership-codeowners-syntax-valid",
  "default-branch-name": "settings-default-branch-name",
  "default-branch-protected": "settings-default-branch-protected",
  "default-branch-requires-review": "settings-default-branch-requires-review",
  "repo-has-description": "settings-has-description",
  "recently-active": "settings-recently-active",
};

/** An id of the library's 0.1, as its package's namespace and the id its 0.2 has: `docs-readme-exists` is `docs` and `readme-exists`. */
export function sinceNamespaces(id: string): { namespace: string; id: string } {
  const at = id.indexOf("-");
  return { namespace: id.slice(0, at), id: id.slice(at + 1) };
}

/** A recipe of the library as a catalog names it: the namespace of its package, a dot, and its id. */
const inCatalog = (before: string): string => {
  const { namespace, id } = sinceNamespaces(before);
  return `${namespace}.${id}`;
};

/**
 * Recipes with the ids, severities and parameters of the library's, for what reads a catalog
 * without evaluating: the tests' own recipes, each under the id a catalog has for its counterpart.
 */
export const libraryStandIns: readonly Recipe[] = standardRecipes.map((recipe) => ({
  ...recipe,
  id: inCatalog(COUNTERPARTS[recipe.id] as string),
  dependsOn: recipe.dependsOn?.map((id) => inCatalog(COUNTERPARTS[id] as string)),
}));

/**
 * What `bun install` does for the packages a new control repo starts with, without the
 * network: each is installed, with a recipe of every id the first policy names. They stand in
 * for the packages of the community library, which no test downloads: the recipes of the
 * settings package read a setting, the others look for a file.
 */
export function installStarterPackages(root: string): void {
  for (const [name, { recipes }] of Object.entries(STARTER_PACKAGES)) {
    const check = name.endsWith("-settings")
      ? "  check:\n    setting: { path: defaultBranch.protected, equals: true }"
      : "  check:\n    fileExists: README.md";
    write(join(root, "node_modules", ...name.split("/")), {
      "package.json": `${JSON.stringify({ name, version: "0.1.0", peerDependencies: { "@lanterna-rubra/sdk": SDK_RANGE } })}\n`,
      ...Object.fromEntries(recipes.map((id) => [`recipes/${id}.yml`, yamlRecipe(id, check)])),
    });
  }
}

/** A control repo that names the packages a new one starts with, installed as above, and has no policies. */
export function controlRepoWithStarterPackages(files: Record<string, string> = {}): string {
  const root = controlRepo({
    "lanterna-rubra.yml": `apiVersion: lanterna-rubra/v1\nkind: Config\ncatalog:\n  packages:\n${Object.keys(STARTER_PACKAGES)
      .map((name) => `    - "${name}"\n`)
      .join("")}`,
    ...files,
  });
  depend(root, Object.fromEntries(Object.entries(STARTER_PACKAGES).map(([name, { range }]) => [name, range])));
  installStarterPackages(root);
  return root;
}

export function controlRepo(files: Record<string, string> = {}): string {
  const root = tempDir("lr-control-");
  write(root, { "lanterna-rubra.yml": "apiVersion: lanterna-rubra/v1\nkind: Config\n", ...files });
  linkSdk(root);
  return root;
}

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
  // Test assertions index freely into parsed output.
  json<T = Record<string, any>>(): T;
}

export async function lr(args: string[], cwd: string, env: Record<string, string | undefined> = {}): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    color: false,
    cwd,
    env: {
      ...process.env,
      GITHUB_TOKEN: undefined,
      GH_TOKEN: undefined,
      LR_GITHUB_API_URL: undefined,
      AZURE_DEVOPS_EXT_PAT: undefined,
      LR_AZURE_DEVOPS_TOKEN: undefined,
      LR_AZURE_DEVOPS_URL: undefined,
      LR_SERVER_URL: undefined,
      LR_API_TOKEN: undefined,
      ...env,
    },
    captureChildren: true,
  };
  const code = await main(args, io);
  const stdout = out.join("\n");
  return { code, stdout, stderr: err.join("\n"), json: () => JSON.parse(stdout) };
}

export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

export function yamlRecipe(id: string, spec: string, extra = ""): string {
  return `apiVersion: lanterna-rubra/v1\nkind: Recipe\nmetadata:\n  id: ${id}\n  version: 1.0.0\n  title: Recipe ${id}\n  severity: medium\n${extra}spec:\n${spec}\n`;
}

export function codeRecipe(id: string, body: string, extra = ""): string {
  return `import { defineRecipe, fail, pass, z } from "@lanterna-rubra/sdk";\nvoid fail; void pass; void z;\nexport default defineRecipe({\n  id: "${id}", version: "1.0.0", title: "Recipe ${id}", description: "d", severity: "medium",\n  ${extra}\n  ${body}\n});\n`;
}
