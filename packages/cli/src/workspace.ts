import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  type AttributeValue,
  calendarDay,
  type Catalog,
  chainTemplates,
  directoryTemplates,
  implicitlyApplied,
  implicitPolicy,
  loadCatalog,
  mapTemplates,
  type NormalizedSettings,
  type OrgDirectory,
  type Policy,
  resolveCatalogPackages,
  type ScoringRules,
  type TemplateSource,
} from "@lanterna-rubra/core";
import { compileRecipe, type Configuration, type Governance, loadGovernance, parseConfiguration } from "@lanterna-rubra/declarative";
import { standardRecipes, standardTemplates } from "@lanterna-rubra/standard-catalog";
import { parse as parseYaml } from "yaml";

import { UsageError } from "./io.ts";

export const CONFIG_FILE = "lanterna-rubra.yml";

/** The nearest directory at or above `start` that holds a control repo, if any. */
export function findControlRepo(start: string): string | undefined {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, CONFIG_FILE))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

export function requireControlRepo(cwd: string, explicit?: string): string {
  if (explicit !== undefined) {
    const root = resolve(cwd, explicit);
    if (!existsSync(join(root, CONFIG_FILE))) throw new UsageError(`${root} is not a control repo (no ${CONFIG_FILE})`);
    return root;
  }
  const found = findControlRepo(cwd);
  if (!found) {
    throw new UsageError(`Not inside a control repo: no ${CONFIG_FILE} here or in any parent directory. Create one with \`lr init\`.`);
  }
  return found;
}

export interface Workspace {
  /** Control repo root, when there is one. Without it only the standard catalog is available. */
  root?: string;
  catalog: Catalog;
  templates: TemplateSource;
  /** `lanterna-rubra.yml` with its defaults. The defaults alone when there is no file or it is not valid. */
  config: Configuration;
  /** Policies and exemptions of the control repo, checked against the catalog. */
  governance: Governance;
  /** The policies in force: the control repo's, or the implicit one when it has none. */
  policies: Policy[];
  scoring: ScoringRules;
  /** The day exemptions are judged against, in the schedule's time zone. */
  today: string;
}

const DEFAULT_CONFIG = "apiVersion: lanterna-rubra/v1\nkind: Config\n";

async function readConfig(root: string | undefined): Promise<Configuration> {
  if (root !== undefined) {
    try {
      return parseConfiguration(await Bun.file(join(root, CONFIG_FILE)).text(), CONFIG_FILE);
    } catch {
      // `lr validate` reports what is wrong with it; everything else goes on with the defaults.
    }
  }
  return parseConfiguration(DEFAULT_CONFIG);
}

export async function loadWorkspace(root: string | undefined, options: { standard?: boolean; now?: Date } = {}): Promise<Workspace> {
  const config = await readConfig(root);
  // The packages of recipes the control repo names, as they are installed beside it — what the
  // server finds after its own install, so that what passes here is what is accepted there.
  const named = root === undefined ? { packages: [], issues: [] } : await resolveCatalogPackages(root, config.catalog.packages);
  const catalog = await loadCatalog({
    root,
    standard: options.standard === false ? [] : standardRecipes,
    packages: named.packages,
    standardTemplates: Object.keys(standardTemplates),
    compileYaml: compileRecipe,
  });
  catalog.issues.unshift(...named.issues);
  // The organization's templates win over those of a package and over built-in ones of the same name.
  let templates: TemplateSource = mapTemplates({ ...standardTemplates });
  for (const item of named.packages) templates = chainTemplates(directoryTemplates(join(item.root, "templates")), templates);
  templates = chainTemplates(root ? directoryTemplates(join(root, "templates")) : undefined, templates);
  const today = calendarDay(options.now ?? new Date(), config.schedule.timezone);
  const governance = await loadGovernance(root, { recipes: catalog.recipes, maxExemptionDays: config.exemptions.maxDays, today });
  // Without policies: every recipe that can run, except those of packages.
  const usable = new Set(catalog.recipes.map((recipe) => recipe.id));
  const implicit = implicitlyApplied(
    catalog.entries.filter((entry) => usable.has(entry.recipe.id)).map((entry) => ({ id: entry.recipe.id, origin: entry.origin })),
  );
  const policies = governance.hasPolicies ? governance.policies : [implicitPolicy(implicit)];
  return { root, catalog, templates, config, governance, policies, scoring: config.scoring, today };
}

async function readDataFile(path: string, what: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new UsageError(`${what} file not found: ${path}`);
  try {
    return parseYaml(await file.text());
  } catch (error) {
    throw new UsageError(`${what} file ${path} is not valid YAML or JSON: ${(error as Error).message.split("\n")[0]}`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Data that a local checkout cannot supply, given through `--context`. */
export interface ContextFile {
  settings?: NormalizedSettings;
  org?: OrgDirectory;
  attributes?: Record<string, AttributeValue>;
}

export async function readContextFile(path: string): Promise<ContextFile> {
  const data = await readDataFile(path, "Context");
  if (!isObject(data)) throw new UsageError(`Context file ${path} must be a mapping with any of: settings, org, attributes`);
  const unknown = Object.keys(data).filter((key) => !["settings", "org", "attributes"].includes(key));
  if (unknown.length > 0)
    throw new UsageError(`Context file ${path} has unknown keys: ${unknown.join(", ")} (expected settings, org, attributes)`);

  const context: ContextFile = {};
  if (data.settings !== undefined) {
    if (!isObject(data.settings)) throw new UsageError(`Context file ${path}: settings must be a mapping`);
    context.settings = data.settings as NormalizedSettings;
  }
  if (data.org !== undefined) {
    const org = data.org;
    if (!isObject(org) || !Array.isArray(org.members) || !org.members.every((member) => typeof member === "string")) {
      throw new UsageError(`Context file ${path}: org needs a list of members`);
    }
    if (org.teams !== undefined && !isObject(org.teams))
      throw new UsageError(`Context file ${path}: org.teams must map team names to member lists`);
    context.org = { members: org.members as string[], teams: (org.teams as Record<string, string[]> | undefined) ?? {} };
  }
  if (data.attributes !== undefined) {
    if (!isObject(data.attributes)) throw new UsageError(`Context file ${path}: attributes must be a mapping`);
    context.attributes = data.attributes as Record<string, AttributeValue>;
  }
  return context;
}

/** Parameter overrides by recipe id, given through `--params`. */
export async function readParamsFile(path: string): Promise<Record<string, unknown>> {
  const data = await readDataFile(path, "Params");
  if (!isObject(data)) throw new UsageError(`Params file ${path} must map recipe ids to parameter values`);
  return data;
}

export function parseAttributes(pairs: readonly string[]): Record<string, AttributeValue> {
  const attributes: Record<string, AttributeValue> = {};
  for (const pair of pairs) {
    const index = pair.indexOf("=");
    if (index <= 0) throw new UsageError(`--attr expects key=value, got ${JSON.stringify(pair)}`);
    attributes[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return attributes;
}
