import { mkdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { sha256Hex } from "./canonical.ts";
import { errorMessage } from "./errors.ts";
import { findCycle } from "./graph.ts";
import { defineRecipe, ID_PATTERN, packageNamespace, qualifyRecipe, type Recipe } from "./model/index.ts";

export type RecipeKind = "code" | "yaml";

export interface CatalogEntry {
  recipe: Recipe;
  kind: RecipeKind;
  /** Where the recipe came from: the organization's control repo, or a package it names. */
  origin: "local" | "package";
  /**
   * The package a recipe of origin `package` came from, at the version that is installed, and
   * the namespace its recipes have in this catalog.
   */
  package?: { name: string; version: string; namespace?: string };
  /**
   * Path of the source file: relative to the control repo root, or — for a package's recipe —
   * the package's name followed by the path inside it. Absent for a recipe that was not
   * loaded from a file.
   */
  file?: string;
  /** Hash of what will actually run: the bundle for code recipes, the document for YAML ones. */
  digest: string;
  /** What will actually run, as text: the bundle or the document. */
  source?: string;
}

export interface CatalogIssue {
  severity: "error" | "warning";
  code:
    | "load_failed"
    | "duplicate_id"
    | "unknown_dependency"
    | "dependency_cycle"
    | "invalid_param_defaults"
    | "package_unavailable"
    | "package_namespace"
    | "package_part"
    | "package_incompatible"
    | "package_engine_unstated"
    | "duplicate_template";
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

/** A package of recipes a control repo names, as it is installed. */
export interface CatalogPackage {
  name: string;
  version: string;
  /** The directory the package is installed in. It is laid out like a control repo: `recipes/`, `templates/`. */
  root: string;
  /** The versions of the recipe SDK the package says it works with, as it states them. */
  sdk?: string;
  /**
   * What the ids of its recipes are qualified by in the catalog: `docs`, for `docs.readme-exists`.
   * Absent only where a caller builds the value by hand; the loader then takes it from the name.
   */
  namespace?: string;
  /** The recipes of the package that enter the catalog, by their own ids or globs of them. Absent: all. */
  include?: readonly string[];
  /** The recipes of the package that stay out, by their own ids or globs of them. */
  exclude?: readonly string[];
}

/**
 * A package as a control repo names it in `catalog.packages`: its name alone, or its name with
 * the namespace to give its recipes in place of the one its name gives, and the part of it
 * that enters the catalog.
 */
export type CatalogPackageRequest = string | { name: string; as?: string; include?: readonly string[]; exclude?: readonly string[] };

export interface LoadCatalogOptions {
  /** Control repo root. Recipes are discovered under `<root>/recipes`. */
  root?: string;
  /**
   * The packages the control repo names (`resolveCatalogPackages`). Their recipes enter the
   * catalog, each under the namespace of its package.
   */
  packages?: readonly CatalogPackage[];
  /** Compiler for declarative recipes. Injected so that the engine does not depend on it. */
  compileYaml?: (text: string, file: string) => Recipe;
  /** Where bundles are written. Defaults to `<root>/.lanterna-rubra/cache/bundles`. */
  cacheDir?: string;
}

/** A load failure, named by its file once: declarative errors already carry `file:line`. */
function loadFailure(file: string, error: unknown): CatalogIssue {
  const text = (error as Error)?.name === "DeclarativeError" ? (error as Error).message : errorMessage(error);
  return { severity: "error", code: "load_failed", file, message: text.startsWith(file) ? text : `${file}: ${text}` };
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
    throw new Error(`could not bundle: ${errorMessage(error)}`, { cause: error });
  }
  const digest = sha256Hex(bundle);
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

/** The recipes under `<root>/recipes`, loaded. `label` is how a file is named in messages and in the entry. */
async function loadSource(
  root: string,
  cacheDir: string,
  options: LoadCatalogOptions,
  from: Pick<CatalogEntry, "origin" | "package">,
  label: (file: string) => string,
): Promise<{ entries: CatalogEntry[]; issues: CatalogIssue[] }> {
  const entries: CatalogEntry[] = [];
  const issues: CatalogIssue[] = [];
  const files = await discoverRecipeFiles(root);
  for (const path of files.yaml) {
    const file = label(path);
    try {
      if (!options.compileYaml) throw new Error("declarative recipes are not supported in this context");
      const text = await Bun.file(join(root, path)).text();
      entries.push({ recipe: options.compileYaml(text, file), kind: "yaml", ...from, file, digest: sha256Hex(text), source: text });
    } catch (error) {
      issues.push(loadFailure(file, error));
    }
  }
  for (const path of files.code) {
    const file = label(path);
    try {
      const loaded = await loadCodeRecipe(join(root, path), cacheDir);
      entries.push({ ...loaded, kind: "code", ...from, file });
    } catch (error) {
      issues.push(loadFailure(file, error));
    }
  }
  return { entries: entries.sort((a, b) => (a.file ?? "").localeCompare(b.file ?? "")), issues };
}

/** Names of the files under `<directory>`, sorted. Nothing when there is no such directory. */
async function fileNames(directory: string): Promise<string[]> {
  try {
    const names: string[] = [];
    for await (const path of new Bun.Glob("**/*").scan({ cwd: directory, onlyFiles: true, followSymlinks: false })) {
      names.push(path.replaceAll("\\", "/"));
    }
    return names.sort();
  } catch {
    return [];
  }
}

/** The names a control repo may give in `catalog.packages`: those of the npm registry. */
export const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** The package recipes are written against. A package of recipes says which versions of it, as a peer dependency. */
export const SDK_PACKAGE = "@lanterna-rubra/sdk";

/**
 * The versions of the recipe SDK a package says it works with — a range, as npm writes one — if
 * it says. What names no version (`latest`, `workspace:*`, a slip of the hand) says nothing: the
 * runtime reads such text as "any version", and a check that anything passes is no check.
 */
export function statedSdk(manifest: Record<string, unknown> | undefined): string | undefined {
  const peers = manifest?.peerDependencies;
  const stated = typeof peers === "object" && peers !== null ? (peers as Record<string, unknown>)[SDK_PACKAGE] : undefined;
  if (typeof stated !== "string") return undefined;
  const range = stated.trim();
  return /\d/.test(range) || range === "*" ? range : undefined;
}

/** The release a version is, or leads to: `0.4.0-rc.1` and `0.4.0+build` are both `0.4.0`. */
export function releaseOf(version: string): string {
  const marks = [version.indexOf("-"), version.indexOf("+")].filter((at) => at >= 0);
  return marks.length === 0 ? version : version.slice(0, Math.min(...marks));
}

/**
 * Whether a package that states `range` works with the engine at `version`. A version before a
 * release — `0.4.0-rc.1` — counts as the release it leads to.
 */
export function sdkIncludes(range: string, version: string): boolean {
  return Bun.semver.satisfies(releaseOf(version), range);
}

/**
 * Which way to look for a version of a package that works with the engine: `newer` when the
 * engine is past every version the package names, `older` when it is before every one of them.
 */
function whereToLook(range: string, version: string): "newer" | "older" | undefined {
  const named = [...range.matchAll(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/g)].map((match) => `${match[1]}.${match[2] ?? 0}.${match[3] ?? 0}`);
  if (named.length === 0) return undefined;
  const engine = releaseOf(version);
  if (named.every((one) => Bun.semver.order(engine, one) > 0)) return "newer";
  if (named.every((one) => Bun.semver.order(engine, one) < 0)) return "older";
  return undefined;
}

/**
 * Find the packages a control repo names, where its dependencies are installed. A package
 * must be a dependency in the control repo's `package.json`, be installed, and have recipes:
 * a name that is none of these is a mistake, and is reported as one.
 *
 * With `engine`, the version of the engine that will run the recipes, a package that says it
 * was written for other versions of the recipe SDK is refused; one that says nothing is let
 * in with a warning.
 */
export async function resolveCatalogPackages(
  root: string,
  named: readonly CatalogPackageRequest[],
  options: { engine?: string } = {},
): Promise<{ packages: CatalogPackage[]; issues: CatalogIssue[] }> {
  const packages: CatalogPackage[] = [];
  const issues: CatalogIssue[] = [];
  if (named.length === 0) return { packages, issues };
  const requests = new Map<string, Exclude<CatalogPackageRequest, string>>();
  for (const request of named) {
    const entry = typeof request === "string" ? { name: request } : request;
    if (!requests.has(entry.name)) requests.set(entry.name, entry);
  }
  const names = [...requests.keys()];
  /** Who has each namespace: two packages with one would give two recipes one id. */
  const namespaces = new Map<string, string>();
  const unavailable = (message: string): void => {
    issues.push({ severity: "error", code: "package_unavailable", file: "lanterna-rubra.yml", message: `catalog.packages: ${message}` });
  };
  const readJson = async (path: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const data: unknown = await Bun.file(path).json();
      return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const manifest = await readJson(join(root, "package.json"));
  const declared = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const group = manifest?.[field];
    if (typeof group === "object" && group !== null) for (const name of Object.keys(group)) declared.add(name);
  }
  for (const name of [...new Set(names)].sort()) {
    if (!PACKAGE_NAME.test(name)) {
      unavailable(`${JSON.stringify(name)} is not the name of a package`);
      continue;
    }
    if (!declared.has(name)) {
      unavailable(
        manifest === undefined
          ? `"${name}" is named, and the control repo has no package.json to depend on it. Run "bun add ${name}" and commit package.json and the lockfile.`
          : `"${name}" is not a dependency in package.json. Run "bun add ${name}" and commit package.json and the lockfile.`,
      );
      continue;
    }
    const directory = join(root, "node_modules", ...name.split("/"));
    const installed = await readJson(join(directory, "package.json"));
    if (installed === undefined || typeof installed.version !== "string") {
      unavailable(`"${name}" is not installed. Run "bun install" in the control repo.`);
      continue;
    }
    const found = await discoverRecipeFiles(directory);
    if (found.code.length + found.yaml.length === 0) {
      unavailable(`"${name}" has no recipes: a package of recipes keeps them under recipes/, as a control repo does.`);
      continue;
    }
    const sdk = statedSdk(installed);
    if (options.engine !== undefined) {
      if (sdk === undefined) {
        issues.push({
          severity: "warning",
          code: "package_engine_unstated",
          file: "lanterna-rubra.yml",
          message: `catalog.packages: "${name}" does not say which versions of the recipe SDK it works with (peerDependencies["${SDK_PACKAGE}"] in its package.json), so that is not checked.`,
        });
      } else if (!sdkIncludes(sdk, options.engine)) {
        const where = whereToLook(sdk, options.engine);
        const advice =
          where === "newer"
            ? `Look for a newer version of "${name}", one that names ${options.engine}: bun update ${name}.`
            : where === "older"
              ? `Look for an older version of "${name}", one that names ${options.engine} — or upgrade this installation.`
              : `Look for a version of "${name}" that names ${options.engine}.`;
        issues.push({
          severity: "error",
          code: "package_incompatible",
          file: "lanterna-rubra.yml",
          message: `catalog.packages: "${name}" ${installed.version} was written for ${SDK_PACKAGE} ${sdk}, and this is ${options.engine}. ${advice}`,
        });
        continue;
      }
    }
    const request = requests.get(name) ?? { name };
    const namespace = request.as ?? packageNamespace(name);
    const misnamed = (message: string): void => {
      issues.push({ severity: "error", code: "package_namespace", file: "lanterna-rubra.yml", message: `catalog.packages: ${message}` });
    };
    if (namespace === undefined) {
      misnamed(`nothing in the name "${name}" can be the namespace of its recipes. Give it one: { name: "${name}", as: <namespace> }.`);
      continue;
    }
    if (!ID_PATTERN.test(namespace)) {
      misnamed(`"${name}" is given the namespace ${JSON.stringify(namespace)}, which is not one: lowercase letters, digits and dashes.`);
      continue;
    }
    const taken = namespaces.get(namespace);
    if (taken !== undefined) {
      misnamed(
        `"${taken}" and "${name}" both give their recipes the namespace "${namespace}". Give one of them another: { name: "${name}", as: <namespace> }.`,
      );
      continue;
    }
    namespaces.set(namespace, name);
    if (request.include !== undefined && request.exclude !== undefined) {
      issues.push({
        severity: "error",
        code: "package_part",
        file: "lanterna-rubra.yml",
        message: `catalog.packages: "${name}" has both include and exclude. Name the recipes that enter the catalog, or those that stay out.`,
      });
      continue;
    }
    packages.push({
      name,
      version: installed.version,
      root: directory,
      namespace,
      ...(sdk === undefined ? {} : { sdk }),
      ...(request.include === undefined ? {} : { include: request.include }),
      ...(request.exclude === undefined ? {} : { exclude: request.exclude }),
    });
  }
  return { packages, issues };
}

/**
 * The part of a package a control repo asks for: which of its recipes enter the catalog, by
 * their own ids. A pattern that matches no recipe of the package is a mistake, and is reported.
 */
function partOf(item: CatalogPackage, ids: readonly string[]): { kept: Set<string>; issues: CatalogIssue[] } {
  const issues: CatalogIssue[] = [];
  const patterns = item.include ?? item.exclude;
  if (patterns === undefined) return { kept: new Set(ids), issues };
  const field = item.include === undefined ? "exclude" : "include";
  const matched = new Set<string>();
  for (const pattern of patterns) {
    const glob = new Bun.Glob(pattern);
    const found = ids.filter((id) => id === pattern || glob.match(id));
    if (found.length === 0) {
      issues.push({
        severity: "error",
        code: "package_part",
        file: "lanterna-rubra.yml",
        message: `catalog.packages: ${field} of "${item.name}" names ${JSON.stringify(pattern)}, and the package has no such recipe. It has: ${ids.join(", ") || "none"}.`,
      });
    }
    for (const id of found) matched.add(id);
  }
  return { kept: field === "include" ? matched : new Set(ids.filter((id) => !matched.has(id))), issues };
}

/**
 * Load the organization's recipes, and those of the packages it names, into one catalog.
 * A recipe that fails to load is reported and does not prevent the others from loading.
 */
export async function loadCatalog(options: LoadCatalogOptions = {}): Promise<Catalog> {
  const issues: CatalogIssue[] = [];
  let local: CatalogEntry[] = [];
  const root = options.root === undefined ? undefined : resolve(options.root);
  const cacheDir = options.cacheDir ?? (root === undefined ? undefined : join(root, ".lanterna-rubra", "cache", "bundles"));

  if (root !== undefined && cacheDir !== undefined) {
    const loaded = await loadSource(root, cacheDir, options, { origin: "local" }, (file) => file);
    local = loaded.entries;
    issues.push(...loaded.issues);
  }

  // Duplicate ids among the organization's own recipes are an error. Neither copy is evaluated:
  // the id is marked broken below, because guessing which one was meant would hide the mistake.
  const byId = new Map<string, CatalogEntry>();
  for (const entry of local) {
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

  // The recipes of the packages the control repo names. Each enters the catalog under the
  // namespace of its package, so an id of one package is never an id of another, nor of the
  // organization's own. What the control repo leaves out of a package is not loaded into it.
  const packages = [...(options.packages ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  /** The recipes a control repo left out of a package, and the package of each: for the message a dependency on one gets. */
  const leftOut = new Map<string, string>();
  for (const item of packages) {
    if (cacheDir === undefined) break;
    const namespace = item.namespace ?? packageNamespace(item.name);
    if (namespace === undefined) {
      issues.push({
        severity: "error",
        code: "package_namespace",
        file: "lanterna-rubra.yml",
        message: `catalog.packages: nothing in the name "${item.name}" can be the namespace of its recipes`,
      });
      continue;
    }
    const from = { origin: "package" as const, package: { name: item.name, version: item.version, namespace } };
    const loaded = await loadSource(item.root, cacheDir, options, from, (file) => `${item.name}/${file}`);
    issues.push(...loaded.issues);
    const part = partOf(item, [...new Set(loaded.entries.map((entry) => entry.recipe.id))].sort());
    issues.push(...part.issues);
    for (const loadedEntry of loaded.entries) {
      const entry: CatalogEntry = { ...loadedEntry, recipe: qualifyRecipe(loadedEntry.recipe, namespace) };
      if (!part.kept.has(loadedEntry.recipe.id)) {
        leftOut.set(entry.recipe.id, item.name);
        continue;
      }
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
  }

  // Templates have one set of names: they are not qualified as ids are. The control repo's own
  // template replaces any other of its name; between packages, nothing says which was meant.
  const templateOwner = new Map<string, string>();
  for (const item of packages) {
    for (const name of await fileNames(join(item.root, "templates"))) {
      const owner = templateOwner.get(name);
      if (owner !== undefined) {
        issues.push({
          severity: "error",
          code: "duplicate_template",
          file: `${item.name}/templates/${name}`,
          message: `Template "${name}" of the package ${item.name} is also a template of ${owner}`,
        });
        continue;
      }
      templateOwner.set(name, `the package ${item.name}`);
    }
  }

  const entries = [...byId.values()].sort((a, b) => a.recipe.id.localeCompare(b.recipe.id));
  for (const issue of validateCatalog(entries)) {
    // A dependency the control repo itself left out reads as a mistake of the package's otherwise.
    const missing = issue.code === "unknown_dependency" ? /depends on "([^"]+)"/.exec(issue.message)?.[1] : undefined;
    const owner = missing === undefined ? undefined : leftOut.get(missing);
    issues.push(
      owner === undefined
        ? issue
        : {
            ...issue,
            message: `Recipe "${issue.recipeId}" depends on "${missing}", which catalog.packages leaves out of "${owner}". Let it in, or leave out "${issue.recipeId}" as well.`,
          },
    );
  }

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
