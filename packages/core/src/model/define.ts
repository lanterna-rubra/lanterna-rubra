import { parseDuration } from "./duration.ts";
import { ID_PATTERN, RECIPE_REFERENCE } from "./namespace.ts";
import { secretNameProblem } from "./secret-name.ts";
import {
  type CheckResult,
  type Evidence,
  type FailResult,
  INPUT_KINDS,
  type ParamsSchema,
  type PassResult,
  PROVIDER_IDS,
  type Recipe,
  RECIPE_BRAND,
  type RecipeDefinition,
  SEVERITIES,
} from "./types.ts";

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d+)?$/i;

/** Raised when a recipe's manifest is invalid. Identify it by `name`, not `instanceof`. */
export class RecipeDefinitionError extends Error {
  override readonly name = "RecipeDefinitionError";
  constructor(
    readonly recipeId: string | undefined,
    readonly field: string,
    problem: string,
  ) {
    super(`Invalid recipe${recipeId ? ` "${recipeId}"` : ""}: field "${field}" ${problem}`);
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate and normalize a recipe.
 *
 * Idempotent: passing an already-defined recipe returns an equivalent recipe. The engine relies on
 * this to re-validate recipes that were defined by a different copy of the SDK.
 */
export function defineRecipe<const S extends ParamsSchema | undefined = undefined>(definition: RecipeDefinition<S>): Recipe {
  if (!isPlainObject(definition)) {
    throw new RecipeDefinitionError(undefined, "(recipe)", "must be an object");
  }
  const def = definition as unknown as Record<string, unknown>;
  const id = typeof def.id === "string" ? def.id : undefined;
  const bad = (field: string, problem: string) => new RecipeDefinitionError(id, field, problem);

  if (typeof def.id !== "string" || !ID_PATTERN.test(def.id)) {
    throw bad("id", `must be kebab-case (lowercase letters, digits and dashes), got ${JSON.stringify(def.id)}`);
  }
  if (typeof def.version !== "string" || !SEMVER_PATTERN.test(def.version)) {
    throw bad("version", `must be a semantic version such as "1.0.0", got ${JSON.stringify(def.version)}`);
  }
  for (const field of ["title", "description"] as const) {
    if (typeof def[field] !== "string" || (def[field] as string).trim() === "") {
      throw bad(field, "must be a non-empty string");
    }
  }
  if (!SEVERITIES.includes(def.severity as never)) {
    throw bad("severity", `must be one of ${SEVERITIES.join(", ")}, got ${JSON.stringify(def.severity)}`);
  }
  for (const field of ["category", "docsUrl"] as const) {
    if (def[field] !== undefined && typeof def[field] !== "string") throw bad(field, "must be a string");
  }
  for (const field of ["tags", "dependsOn", "network", "secrets"] as const) {
    if (def[field] !== undefined && !isStringArray(def[field])) throw bad(field, "must be a list of strings");
  }

  const dependsOn = [...new Set((def.dependsOn as string[] | undefined) ?? [])];
  for (const dep of dependsOn) {
    // A recipe of the same control repo or package by its id, or a package's by its namespace: `docs.readme-exists`.
    if (!RECIPE_REFERENCE.test(dep)) throw bad("dependsOn", `contains an invalid recipe id ${JSON.stringify(dep)}`);
    if (dep === def.id) throw bad("dependsOn", "must not contain the recipe itself");
  }

  const inputs = def.inputs === undefined ? ["content"] : def.inputs;
  if (!isStringArray(inputs) || inputs.length === 0) throw bad("inputs", "must be a non-empty list");
  for (const input of inputs) {
    if (!INPUT_KINDS.includes(input as never)) {
      throw bad("inputs", `contains unknown value ${JSON.stringify(input)}; expected ${INPUT_KINDS.join(", ")}`);
    }
  }

  if (def.providers !== undefined) {
    if (!isStringArray(def.providers) || def.providers.length === 0) {
      throw bad("providers", "must be a non-empty list");
    }
    for (const provider of def.providers) {
      if (!PROVIDER_IDS.includes(provider as never)) {
        throw bad("providers", `contains unknown value ${JSON.stringify(provider)}; expected ${PROVIDER_IDS.join(", ")}`);
      }
    }
  }

  const network = (def.network as string[] | undefined) ?? [];
  for (const host of network) {
    if (!HOST_PATTERN.test(host)) {
      throw bad("network", `contains ${JSON.stringify(host)}, which is not a host name (no scheme, no path)`);
    }
  }

  const secrets = [...new Set((def.secrets as string[] | undefined) ?? [])];
  for (const name of secrets) {
    const problem = secretNameProblem(name);
    if (problem !== undefined) throw bad("secrets", `contains ${JSON.stringify(name)}: the name of a secret ${problem}`);
  }

  if (def.ttl !== undefined && parseDuration(def.ttl) === undefined) {
    throw bad("ttl", `must be a duration such as "12h" or "7d", got ${JSON.stringify(def.ttl)}`);
  }
  if (inputs.includes("external") && def.ttl === undefined) {
    throw bad("ttl", 'is required when inputs contains "external": say how long a result stays valid, for example "24h"');
  }

  if (def.params !== undefined && typeof (def.params as { safeParse?: unknown })?.safeParse !== "function") {
    throw bad("params", "must be a schema with a safeParse method (for example a Zod schema)");
  }
  if (def.appliesTo !== undefined && typeof def.appliesTo !== "function" && !isPlainObject(def.appliesTo)) {
    throw bad("appliesTo", "must be a matcher object or a function");
  }
  if (typeof def.check !== "function") throw bad("check", "must be a function");
  if (def.fix !== undefined && typeof def.fix !== "function") throw bad("fix", "must be a function");

  const recipe: Record<string, unknown> = {
    [RECIPE_BRAND]: 1,
    id: def.id,
    version: def.version,
    title: def.title,
    description: def.description,
    severity: def.severity,
    tags: [...((def.tags as string[] | undefined) ?? [])],
    dependsOn,
    inputs: [...new Set(inputs)],
    network: network.map((h) => h.toLowerCase()),
    secrets,
    check: def.check,
  };
  for (const field of ["category", "docsUrl", "providers", "ttl", "params", "appliesTo", "fix"] as const) {
    if (def[field] !== undefined) recipe[field] = def[field];
  }
  return Object.freeze(recipe) as unknown as Recipe;
}

/** True for anything produced by `defineRecipe`, from this or any other copy of the SDK. */
export function isRecipe(value: unknown): value is Recipe {
  return isPlainObject(value) && value[RECIPE_BRAND] === 1 && typeof value.check === "function";
}

export function pass<D = unknown>(options: { message?: string; data?: D } = {}): PassResult<D> {
  const result: PassResult<D> = { status: "pass" };
  if (options.message !== undefined) result.message = options.message;
  if (options.data !== undefined) result.data = options.data;
  return result;
}

export function fail<D = unknown>(options: { message: string; evidence?: Evidence[]; data?: D }): FailResult<D> {
  if (!isPlainObject(options) || typeof options.message !== "string" || options.message.trim() === "") {
    throw new TypeError("fail() requires a non-empty message that tells a repository owner what is wrong");
  }
  const result: FailResult<D> = { status: "fail", message: options.message, evidence: options.evidence ?? [] };
  if (options.data !== undefined) result.data = options.data;
  return result;
}

/** Validate the shape of what a recipe's check returned. Returns a problem description, or null. */
export function describeInvalidResult(value: unknown): string | null {
  if (!isPlainObject(value)) return `check must return pass() or fail(), got ${value === null ? "null" : typeof value}`;
  if (value.status !== "pass" && value.status !== "fail") {
    return `check returned status ${JSON.stringify(value.status)}; a recipe may only return "pass" or "fail"`;
  }
  if (value.status === "fail") {
    if (typeof value.message !== "string" || value.message.trim() === "") return "a failing result needs a message";
    if (value.evidence !== undefined) {
      if (!Array.isArray(value.evidence)) return "evidence must be a list";
      for (const item of value.evidence) {
        if (!isPlainObject(item) || typeof item.detail !== "string") return "every evidence item needs a detail string";
        if (item.path !== undefined && typeof item.path !== "string") return "evidence path must be a string";
        if (item.line !== undefined && typeof item.line !== "number") return "evidence line must be a number";
      }
    }
  } else if (value.message !== undefined && typeof value.message !== "string") {
    return "message must be a string";
  }
  return null;
}

export type { CheckResult };
