import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  type AttributeValue,
  type Catalog,
  chainTemplates,
  directoryTemplates,
  loadCatalog,
  mapTemplates,
  type NormalizedSettings,
  type OrgDirectory,
  type TemplateSource,
} from "@lanterna-rubra/core";
import { compileRecipe } from "@lanterna-rubra/declarative";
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
}

export async function loadWorkspace(root: string | undefined, options: { standard?: boolean } = {}): Promise<Workspace> {
  const catalog = await loadCatalog({
    root,
    standard: options.standard === false ? [] : standardRecipes,
    compileYaml: compileRecipe,
  });
  // The organization's templates win over built-in ones of the same name.
  const templates = chainTemplates(root ? directoryTemplates(join(root, "templates")) : undefined, mapTemplates({ ...standardTemplates }));
  return { root, catalog, templates };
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
