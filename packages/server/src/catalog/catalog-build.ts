import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { calendarDay, type CatalogEntry, hashOf, loadCatalog, resolveCatalogPackages, sha256Hex } from "@lanterna-rubra/core";
import { compileRecipe, type Configuration, ConfigurationError, loadGovernance, parseConfiguration } from "@lanterna-rubra/declarative";
import { findCatalogVersion, insertCatalogVersion, type RecipeManifestRecord, type StoredRecipe } from "@lanterna-rubra/store";

import type { ControlSource, CoreDeps } from "../deps.ts";
import { ENGINE_VERSION } from "../version.ts";

export const CONFIG_FILE = "lanterna-rubra.yml";
const LOCKFILES = ["bun.lock", "bun.lockb"];

/** The catalog could not be built. `messages` are what `lr validate` would print. */
export class CatalogBuildError extends Error {
  override readonly name = "CatalogBuildError";
  constructor(readonly messages: string[]) {
    super(messages.join("\n"));
  }
}

export interface CatalogBuildResult {
  id: number;
  /** False when a version built earlier from the same source was found. */
  built: boolean;
  commit?: string;
}

export interface CatalogBuildOptions {
  /** Variables passed to the dependency installer in addition to the minimal set (registry settings, proxies). */
  installEnv?: Record<string, string>;
  installTimeoutMs?: number;
  /** The moment exemptions are checked against. The clock of the run that builds. */
  now?: () => Date;
  /**
   * Build for a preview: a version of its own, even of a source the catalog was built from
   * already, that is never the active one and changes nothing the installation knows of its recipes.
   */
  preview?: boolean;
}

export function manifestOf(entry: CatalogEntry): RecipeManifestRecord {
  const recipe = entry.recipe;
  const manifest: RecipeManifestRecord = {
    id: recipe.id,
    version: recipe.version,
    title: recipe.title,
    description: recipe.description,
    severity: recipe.severity,
    tags: [...recipe.tags],
    dependsOn: [...recipe.dependsOn],
    inputs: [...recipe.inputs],
    network: [...recipe.network],
    secrets: [...recipe.secrets],
    hasFix: recipe.fix !== undefined,
    hasParams: recipe.params !== undefined,
  };
  if (recipe.category !== undefined) manifest.category = recipe.category;
  if (recipe.docsUrl !== undefined) manifest.docsUrl = recipe.docsUrl;
  if (recipe.providers !== undefined) manifest.providers = [...recipe.providers];
  if (recipe.ttl !== undefined) manifest.ttl = recipe.ttl;
  return manifest;
}

/**
 * The digest a recipe is stored and fingerprinted under: what runs, by which engine. Salting
 * with the engine version means an upgrade of the server re-evaluates every pair once — the
 * engine is part of what produces a result.
 */
export function storedDigest(entry: Pick<CatalogEntry, "kind" | "digest"> & { package?: { namespace?: string } }): string {
  // A package's recipe goes by the namespace its package has in this catalog: the same file
  // under another namespace is another recipe, with other ids for what it depends on.
  const namespace = entry.package?.namespace;
  return sha256Hex(`${ENGINE_VERSION}\n${entry.kind}\n${entry.digest}${namespace === undefined ? "" : `\n${namespace}`}`);
}

const INSTALL_ENV = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NPM_CONFIG_REGISTRY",
  "BUN_CONFIG_REGISTRY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
];

/**
 * Install a control repo's dependencies exactly as its lockfile says, running no package
 * scripts. The installer is this executable itself, asked to behave as Bun.
 */
async function install(directory: string, options: CatalogBuildOptions): Promise<void> {
  const env: Record<string, string> = { BUN_BE_BUN: "1" };
  for (const name of INSTALL_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, options.installEnv);
  const child = Bun.spawn([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts", "--no-progress"], {
    cwd: directory,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill(), options.installTimeoutMs ?? 300_000);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  if (exitCode !== 0) {
    const detail = `${stderr}\n${stdout}`.trim().split("\n").slice(-12).join("\n");
    throw new CatalogBuildError([`Installing the control repo's dependencies failed (exit code ${exitCode}):\n${detail}`]);
  }
}

const MAX_TEMPLATE_BYTES = 4 * 1024 * 1024;

/**
 * The control repo's templates, by the name a fix renders them under. A fix runs long after the
 * build's files are gone, and on another machine: the catalog version carries what it needs.
 */
async function readTemplates(directory: string): Promise<Record<string, string>> {
  const templates: Record<string, string> = {};
  let bytes = 0;
  let names: string[];
  try {
    names = [...new Bun.Glob("**/*").scanSync({ cwd: directory, onlyFiles: true, followSymlinks: false })].sort();
  } catch {
    return templates;
  }
  for (const name of names) {
    const file = Bun.file(join(directory, name));
    bytes += file.size;
    if (bytes > MAX_TEMPLATE_BYTES)
      throw new CatalogBuildError([`templates/: the templates are larger than ${MAX_TEMPLATE_BYTES / 1024 / 1024} MB together`]);
    templates[name.replaceAll("\\", "/")] = await file.text();
  }
  return templates;
}

/**
 * Stage 1 of a run: make sure a catalog version exists for the control repo as it is now, and
 * return it. A source that was built before is not built again. Throws `CatalogBuildError`
 * when the catalog is not valid, leaving whatever version is active untouched.
 */
export async function buildCatalog(deps: CoreDeps, source: ControlSource, options: CatalogBuildOptions = {}): Promise<CatalogBuildResult> {
  let snapshot: Awaited<ReturnType<ControlSource["resolve"]>>;
  try {
    snapshot = await source.resolve();
  } catch (error) {
    throw new CatalogBuildError([`The control repo (${source.describe()}) could not be resolved: ${(error as Error).message}`]);
  }
  // `format` changes when a build starts storing something it did not before: policies, in 2;
  // the templates fixes render, in 3; in 4 it stopped storing recipes of the product's own, so
  // that a catalog built with them is built again; in 5 a package's recipes are stored under
  // their namespace.
  const key = { engine: ENGINE_VERSION, control: snapshot.key, format: 5 };
  const sourceKey = hashOf(options.preview ? { ...key, preview: true } : key);
  const result = (id: number, built: boolean): CatalogBuildResult =>
    snapshot.commit === undefined ? { id, built } : { id, built, commit: snapshot.commit };
  // A preview of what the catalog was built from already needs no build: it reads that version.
  const known = options.preview ? await findCatalogVersion(deps.db, hashOf(key)) : undefined;
  const existing = known ?? (await findCatalogVersion(deps.db, sourceKey));
  if (existing !== undefined) return result(existing, false);

  await mkdir(deps.workDir, { recursive: true });
  const scratch = await mkdtemp(join(deps.workDir, "catalog-"));
  try {
    let root: string;
    try {
      root = await snapshot.fetch(join(scratch, "source"));
    } catch (error) {
      throw new CatalogBuildError([`The control repo (${source.describe()}) could not be fetched: ${(error as Error).message}`]);
    }

    const configFile = Bun.file(join(root, CONFIG_FILE));
    if (!(await configFile.exists())) throw new CatalogBuildError([`${CONFIG_FILE}: not found at the root of the control repo`]);
    let config: Configuration;
    try {
      config = parseConfiguration(await configFile.text(), CONFIG_FILE);
    } catch (error) {
      if (error instanceof ConfigurationError) throw new CatalogBuildError(error.message.split("\n"));
      throw error;
    }

    if (!snapshot.preinstalled && (await Bun.file(join(root, "package.json")).exists())) {
      const locks = await Promise.all(LOCKFILES.map((name) => Bun.file(join(root, name)).exists()));
      if (!locks.some(Boolean)) {
        throw new CatalogBuildError([
          `package.json: the control repo has no lockfile (${LOCKFILES[0]}). Run "bun install" and commit it, so that every build installs the same dependencies.`,
        ]);
      }
      await install(root, options);
    }

    // The packages of recipes the control repo names, where the install above put them: at the
    // versions of the lockfile, and nothing that is merely installed.
    // A package written for another version of the recipe SDK is refused here, before any of its
    // recipes is loaded: what they would do on this engine is anybody's guess.
    const named = await resolveCatalogPackages(root, config.catalog.packages, { engine: ENGINE_VERSION });
    const unusable = named.issues.filter((issue) => issue.severity === "error");
    if (unusable.length > 0) throw new CatalogBuildError(unusable.map((issue) => issue.message));

    const catalog = await loadCatalog({
      root,
      packages: named.packages,
      compileYaml: compileRecipe,
      cacheDir: join(scratch, "bundles"),
    });
    const errors = catalog.issues.filter((issue) => issue.severity === "error");
    if (errors.length > 0) throw new CatalogBuildError(errors.map((issue) => issue.message));

    // Policies and exemptions are checked against the catalog they are about, by the functions
    // `lr validate` uses: what passes there is what is accepted here.
    const governance = await loadGovernance(root, {
      recipes: catalog.entries.map((entry) => entry.recipe),
      maxExemptionDays: config.exemptions.maxDays,
      today: calendarDay(options.now?.() ?? new Date(), config.schedule.timezone),
    });
    const refused = governance.issues.filter((issue) => issue.severity === "error");
    if (refused.length > 0) throw new CatalogBuildError(refused.map((issue) => issue.message));

    const recipes: StoredRecipe[] = catalog.entries.map((entry) => {
      const stored: StoredRecipe = {
        id: entry.recipe.id,
        digest: storedDigest(entry),
        version: entry.recipe.version,
        kind: entry.kind,
        origin: entry.origin,
        manifest: manifestOf(entry),
      };
      if (entry.package !== undefined) stored.package = { name: entry.package.name, version: entry.package.version };
      if (entry.file !== undefined) stored.file = entry.file;
      if (entry.source !== undefined) stored.source = entry.source;
      return stored;
    });
    // The templates of the named packages, and over them the control repo's own: one of its
    // name replaces a package's. The loader refused two packages with a template of one name.
    const templates: Record<string, string> = {};
    for (const item of named.packages) Object.assign(templates, await readTemplates(join(item.root, "templates")));
    Object.assign(templates, await readTemplates(join(root, "templates")));
    const id = await insertCatalogVersion(deps.db, {
      sourceKey,
      controlCommit: snapshot.commit,
      digest: hashOf(recipes.map((recipe) => [recipe.id, recipe.digest])),
      config: config as unknown as Record<string, unknown>,
      issues: [...catalog.issues, ...governance.issues],
      engineVersion: ENGINE_VERSION,
      ...(options.preview ? { preview: true } : {}),
      recipes,
      governance: { implicit: !governance.hasPolicies, policies: governance.policies, exemptions: governance.exemptions },
      templates,
    });
    deps.log.info("catalog version built", {
      catalogVersionId: id,
      commit: snapshot.commit,
      recipes: recipes.length,
      policies: governance.hasPolicies ? governance.policies.length : "none: every recipe of the control repo's own is enforced everywhere",
      packages: named.packages.map((item) => `${item.name}@${item.version}`),
      exemptions: governance.exemptions.length,
      warnings: catalog.issues.length + governance.issues.length,
    });
    return result(id, true);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
