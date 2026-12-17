import { canonicalJson, hashOf, sha256Hex } from "./canonical.ts";
import { type InputKind, parseDuration, type RepoInfo } from "./model/index.ts";

/**
 * The versions of everything a result can depend on, for one repository at one moment
 * (SPEC §6.3). A recipe's fingerprint covers only the inputs it declares.
 */
export interface InputVersions {
  /** Head commit of the default branch. */
  content?: string;
  /** Hash of the normalized settings snapshot. */
  settings?: string;
  /** Hash of the organization directory snapshot. */
  org?: string;
  /** The run date, `YYYY-MM-DD`. */
  clock?: string;
  /** The moment `external` results are bucketed against, by each recipe's `ttl`. */
  now: Date;
}

/** What the fingerprint needs to know about a recipe. */
export interface FingerprintRecipe {
  id: string;
  /** Hash of the code or document that runs. */
  digest: string;
  inputs: readonly InputKind[];
  dependsOn: readonly string[];
  ttl?: string;
  /** Resolved parameters. */
  params?: unknown;
}

const ABSENT = "-";

/** The version of each input a recipe declares, in a stable form. */
export function inputVersionsFor(recipe: Pick<FingerprintRecipe, "inputs" | "ttl">, versions: InputVersions): Record<string, string> {
  const out: Record<string, string> = {};
  for (const input of recipe.inputs) {
    if (input === "external") {
      // A result that depends on the outside world expires: time is cut into buckets of `ttl`.
      const ttl = parseDuration(recipe.ttl) ?? 86_400_000;
      out.external = String(Math.floor(versions.now.getTime() / ttl));
    } else {
      out[input] = versions[input] ?? ABSENT;
    }
  }
  return out;
}

/**
 * What a recipe sees of the repository itself — name, visibility, topics, attributes — reduced to
 * a hash. Part of every fingerprint, because `appliesTo` and `ctx.repo` read it whatever inputs a
 * recipe declares. The head commit is left out: it is the `content` input.
 */
export function repoDescriptorHash(repo: RepoInfo): string {
  const { headSha: _headSha, ...descriptor } = repo;
  return hashOf({ ...descriptor, topics: [...descriptor.topics].sort(), languages: [...descriptor.languages].sort() });
}

/**
 * The part of a fingerprint that is the same for every repository in a run. Computing it once
 * per recipe keeps planning linear in the number of pairs with a small constant.
 */
export function recipeFingerprintBase(recipe: Pick<FingerprintRecipe, "digest" | "params">): string {
  return sha256Hex(`${recipe.digest}\n${canonicalJson(recipe.params ?? {})}`);
}

/**
 * Fingerprints of every recipe for one repository:
 * `hash(recipe digest, resolved params, input versions, dependency fingerprints)`.
 *
 * `recipes` must be in dependency order. A dependency that is not in the list contributes
 * nothing, which is what a catalog validated by `validateCatalog` never has.
 */
export function fingerprintRepository(
  recipes: readonly FingerprintRecipe[],
  versions: InputVersions,
  repoHash: string,
  bases?: ReadonlyMap<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const recipe of recipes) {
    const inputs = inputVersionsFor(recipe, versions);
    const dependencies = [...recipe.dependsOn].sort().map((id) => `${id}=${out.get(id) ?? ABSENT}`);
    const base = bases?.get(recipe.id) ?? recipeFingerprintBase(recipe);
    out.set(recipe.id, sha256Hex(`${base}\n${repoHash}\n${canonicalJson(inputs)}\n${dependencies.join(",")}`));
  }
  return out;
}

/** Whether a stored result still stands: same fingerprint, and a status that is not `error`. */
export function canCarryForward(stored: { fingerprint: string; status: string } | undefined, fingerprint: string): boolean {
  return stored !== undefined && stored.fingerprint === fingerprint && stored.status !== "error";
}
