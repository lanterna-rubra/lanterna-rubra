import { mkdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { errorMessage } from "./errors.ts";
import { findCycle } from "./graph.ts";
import { defineRecipe, type Recipe } from "./model/index.ts";

export type RecipeKind = "code" | "yaml" | "standard";

export interface CatalogEntry {
  recipe: Recipe;
  kind: RecipeKind;
  /** Where the recipe came from: the standard catalog or the organization's control repo. */
  origin: "standard" | "local";
  /** Path of the source file, relative to the control repo root. Absent for standard recipes. */
  file?: string;
  /** Hash of what will actually run: the bundle for code recipes, the document for YAML ones. */
  digest: string;
  /** What will actually run, as text: the bundle or the document. Absent for standard recipes. */
  source?: string;
}

export interface CatalogIssue {
  severity: "error" | "warning";
  code: "load_failed" | "duplicate_id" | "unknown_dependency" | "dependency_cycle" | "invalid_param_defaults" | "shadows_standard";
  message: string;
  file?: string;
  recipeId?: string;
}

export interface Catalog {
  entries: CatalogEntry[];
  issues: CatalogIssue[];
  /** Recipes that loaded and can be evaluated, in a stable order. */
  recipes: Recipe[];
}

export interface LoadCatalogOptions {
  /** Control repo root. Recipes are discovered under `<root>/recipes`. */
  root?: string;
  /** The built-in catalog. Local recipes with the same id shadow these. */
  standard?: readonly Recipe[];
  /** Compiler for declarative recipes. Injected so that the engine does not depend on it. */
  compileYaml?: (text: string, file: string) => Recipe;
  /** Where bundles are written. Defaults to `<root>/.lanterna-rubra/cache/bundles`. */
  cacheDir?: string;
  /** Digests of standard recipes, by id, when the caller can compute them from their source. */
  standardDigests?: Readonly<Record<string, string>>;
}

/** A load failure, named by its file once: declarative errors already carry `file:line`. */
function loadFailure(file: string, error: unknown): CatalogIssue {
  const text = (error as Error)?.name === "DeclarativeError" ? (error as Error).message : errorMessage(error);
  return { severity: "error", code: "load_failed", file, message: text.startsWith(file) ? text : `${file}: ${text}` };
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function standardDigest(recipe: Recipe): string {
  const { check, fix, appliesTo, params, ...manifest } = recipe;
  return sha256(JSON.stringify(manifest) + String(check) + String(fix ?? "") + String(appliesTo ?? "") + String(!!params));
}

/** Source files of recipes under `<root>/recipes`, relative to the root, sorted. */
export async function discoverRecipeFiles(root: string): Promise<{ code: string[]; yaml: string[] }> {
  const recipesDir = join(root, "recipes");
  const scan = async (pattern: string): Promise<string[]> => {
    const found: string[] = [];
    try {
      for await (const path of new Bun.Glob(pattern).scan({ cwd: recipesDir, dot: false })) {
        const normalized = path.replaceAll("\\", "/");
        const segments = normalized.split("/");
        if (segments.includes("fixtures") || segments.includes("node_modules")) continue;
        if (/\.(test|spec)\.[cm]?[jt]s$/.test(normalized)) continue;
        found.push(`recipes/${normalized}`);
      }
    } catch {
      // No recipes directory: an empty catalog, not an error.
    }
    return found;
  };
  // A code recipe is either `recipes/<id>.ts` or `recipes/<id>/recipe.ts`; helper modules next to
  // a `recipe.ts` are not mistaken for recipes.
  const code = [...(await scan("*.{ts,js,mjs}")), ...(await scan("**/recipe.{ts,js,mjs}"))];
  const yaml = await scan("**/*.{yml,yaml}");
  return { code: [...new Set(code)].sort(), yaml: yaml.sort() };
}

async function loadCodeRecipe(file: string, cacheDir: string): Promise<{ recipe: Recipe; digest: string; source: string }> {
  // Bundle, then load the bundle — never the source. This is the path production takes, and it
  // gives every recipe a digest of exactly the code that runs.
  let bundle: string;
  try {
    const built = await Bun.build({ entrypoints: [file], target: "bun", format: "esm", throw: false });
    if (!built.success) throw new Error(built.logs.map((log) => String(log.message ?? log)).join("; ") || "bundling failed");
    const output = built.outputs.find((artifact) => artifact.kind === "entry-point") ?? built.outputs[0];
    if (!output) throw new Error("bundling produced no output");
    bundle = await output.text();
  } catch (error) {
    throw new Error(`could not bundle: ${errorMessage(error)}`);
  }
  const digest = sha256(bundle);
  await mkdir(cacheDir, { recursive: true });
  const bundlePath = join(cacheDir, `${digest}.mjs`);
  if (!(await Bun.file(bundlePath).exists())) await Bun.write(bundlePath, bundle);

  const module = (await import(pathToFileURL(bundlePath).href)) as { default?: unknown };
  if (module.default === undefined) {
    throw new Error("the file has no default export; write `export default defineRecipe({ ... })`");
  }
  // Re-validate with this engine's own rules: the recipe was defined by its own copy of the SDK.
  return { recipe: defineRecipe(module.default as never), digest, source: bundle };
}

/**
 * Load the standard catalog and the organization's recipes into one catalog.
 * A recipe that fails to load is reported and does not prevent the others from loading.
 */
export async function loadCatalog(options: LoadCatalogOptions = {}): Promise<Catalog> {
  const issues: CatalogIssue[] = [];
  const local: CatalogEntry[] = [];

  if (options.root !== undefined) {
    const root = resolve(options.root);
    const cacheDir = options.cacheDir ?? join(root, ".lanterna-rubra", "cache", "bundles");
    const files = await discoverRecipeFiles(root);

    for (const file of files.yaml) {
      try {
        if (!options.compileYaml) throw new Error("declarative recipes are not supported in this context");
        const text = await Bun.file(join(root, file)).text();
        local.push({ recipe: options.compileYaml(text, file), kind: "yaml", origin: "local", file, digest: sha256(text), source: text });
      } catch (error) {
        issues.push(loadFailure(file, error));
      }
    }
    for (const file of files.code) {
      try {
        const loaded = await loadCodeRecipe(join(root, file), cacheDir);
        local.push({ ...loaded, kind: "code", origin: "local", file });
      } catch (error) {
        issues.push(loadFailure(file, error));
      }
    }
  }

  // Duplicate ids among the organization's own recipes are an error. Neither copy is evaluated:
  // the id is marked broken below, because guessing which one was meant would hide the mistake.
  const byId = new Map<string, CatalogEntry>();
  for (const entry of local.sort((a, b) => (a.file ?? "").localeCompare(b.file ?? ""))) {
    const existing = byId.get(entry.recipe.id);
    if (existing) {
      issues.push({
        severity: "error",
        code: "duplicate_id",
        recipeId: entry.recipe.id,
        file: entry.file,
        message: `Recipe id "${entry.recipe.id}" is defined in both ${existing.file} and ${entry.file}`,
      });
      continue;
    }
    byId.set(entry.recipe.id, entry);
  }
  // A local recipe may deliberately shadow a standard one.
  for (const recipe of options.standard ?? []) {
    const shadow = byId.get(recipe.id);
    if (shadow) {
      issues.push({
        severity: "warning",
        code: "shadows_standard",
        recipeId: recipe.id,
        file: shadow.file,
        message: `${shadow.file} replaces the standard recipe "${recipe.id}"`,
      });
      continue;
    }
    byId.set(recipe.id, {
      recipe,
      kind: "standard",
      origin: "standard",
      digest: options.standardDigests?.[recipe.id] ?? standardDigest(recipe),
    });
  }

  const entries = [...byId.values()].sort((a, b) => a.recipe.id.localeCompare(b.recipe.id));
  issues.push(...validateCatalog(entries));

  // Recipes involved in a structural error cannot be evaluated; everything else can.
  const broken = new Set(
    issues.filter((issue) => issue.severity === "error" && issue.recipeId !== undefined).map((issue) => issue.recipeId as string),
  );
  let usable = entries.filter((entry) => !broken.has(entry.recipe.id));
  // Dropping a recipe may orphan its dependents; drop those too.
  for (let changed = true; changed;) {
    const ids = new Set(usable.map((entry) => entry.recipe.id));
    const next = usable.filter((entry) => entry.recipe.dependsOn.every((dep) => ids.has(dep)));
    changed = next.length !== usable.length;
    usable = next;
  }
  return { entries, issues, recipes: usable.map((entry) => entry.recipe) };
}

/** Structural validation of a set of recipes: dependencies, cycles, parameter defaults. */
export function validateCatalog(entries: readonly CatalogEntry[]): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  const ids = new Set(entries.map((entry) => entry.recipe.id));

  for (const { recipe, file } of entries) {
    for (const dep of recipe.dependsOn) {
      if (!ids.has(dep)) {
        issues.push({
          severity: "error",
          code: "unknown_dependency",
          recipeId: recipe.id,
          file,
          message: `Recipe "${recipe.id}" depends on "${dep}", which is not in the catalog`,
        });
      }
    }
    if (recipe.params) {
      let problem: string | undefined;
      try {
        const parsed = recipe.params.safeParse({});
        if (!parsed.success) {
          problem = parsed.error.issues.map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`).join("; ");
        }
      } catch (error) {
        problem = errorMessage(error);
      }
      if (problem !== undefined) {
        issues.push({
          severity: "error",
          code: "invalid_param_defaults",
          recipeId: recipe.id,
          file,
          message: `Recipe "${recipe.id}" cannot run with its default parameters (${problem}). Give every parameter a default.`,
        });
      }
    }
  }

  const cycle = findCycle(entries.map((entry) => entry.recipe));
  if (cycle) {
    for (const id of new Set(cycle)) {
      issues.push({
        severity: "error",
        code: "dependency_cycle",
        recipeId: id,
        file: entries.find((entry) => entry.recipe.id === id)?.file,
        message: `Dependency cycle: ${cycle.join(" → ")}`,
      });
    }
  }
  return issues;
}

export function relativeTo(root: string, file: string): string {
  return relative(root, file).replaceAll("\\", "/");
}
