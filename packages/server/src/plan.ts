import {
  type FingerprintRecipe,
  fingerprintRepository,
  type InputKind,
  type InputVersions,
  type NormalizedSettings,
  type OrgDirectory,
  type ProviderId,
  recipeFingerprintBase,
  type RepoInfo,
} from "@lanterna-rubra/core";
import type { CatalogVersion, RecipeManifestRecord, StoredRecipe } from "@lanterna-rubra/store";

/** A recipe as planning and workers see it: enough to fingerprint and to order, nothing that runs. */
export interface PlanRecipe extends FingerprintRecipe {
  manifest: RecipeManifestRecord;
  stored: StoredRecipe;
}

/**
 * A catalog version prepared for planning. Built once per version and shared by the planner and
 * the workers, so that both compute the same fingerprints from the same function.
 */
export interface PlanCatalog {
  id: number;
  /** In dependency order. */
  recipes: PlanRecipe[];
  byId: Map<string, PlanRecipe>;
  bases: Map<string, string>;
  /** For each recipe, itself and everything it depends on, directly or not. */
  closures: Map<string, string[]>;
  /** Recipes whose closure reads repository content. */
  needsContent: Set<string>;
}

export function planCatalog(version: CatalogVersion): PlanCatalog {
  const pending = new Map(version.recipes.map((recipe) => [recipe.id, recipe]));
  const ordered: StoredRecipe[] = [];
  const placed = new Set<string>();
  // Kahn's algorithm over a catalog that was validated when it was built: no cycles, no unknown ids.
  while (pending.size > 0) {
    const ready = [...pending.values()]
      .filter((recipe) => recipe.manifest.dependsOn.every((dep) => placed.has(dep) || !pending.has(dep)))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (ready.length === 0) throw new Error(`Catalog version ${version.id} has a dependency cycle`);
    for (const recipe of ready) {
      ordered.push(recipe);
      placed.add(recipe.id);
      pending.delete(recipe.id);
    }
  }
  const recipes: PlanRecipe[] = ordered.map((stored) => {
    const recipe: PlanRecipe = {
      id: stored.id,
      digest: stored.digest,
      inputs: stored.manifest.inputs,
      dependsOn: stored.manifest.dependsOn,
      // Without policies every recipe runs with its default parameters (m1-tasks R2); the
      // defaults themselves are part of the digest.
      params: {},
      manifest: stored.manifest,
      stored,
    };
    if (stored.manifest.ttl !== undefined) recipe.ttl = stored.manifest.ttl;
    return recipe;
  });
  const byId = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const closures = new Map<string, string[]>();
  const needsContent = new Set<string>();
  for (const recipe of recipes) {
    const closure = new Set<string>();
    for (const dep of recipe.dependsOn) for (const id of closures.get(dep) ?? []) closure.add(id);
    closure.add(recipe.id);
    closures.set(recipe.id, [...closure]);
    if ([...closure].some((id) => byId.get(id)?.inputs.includes("content"))) needsContent.add(recipe.id);
  }
  return {
    id: version.id,
    recipes,
    byId,
    bases: new Map(recipes.map((recipe) => [recipe.id, recipeFingerprintBase(recipe)])),
    closures,
    needsContent,
  };
}

/** The selected recipes and everything they depend on, in dependency order. */
export function closureOf(catalog: PlanCatalog, ids: Iterable<string>): PlanRecipe[] {
  const wanted = new Set<string>();
  for (const id of ids) for (const member of catalog.closures.get(id) ?? []) wanted.add(member);
  return catalog.recipes.filter((recipe) => wanted.has(recipe.id));
}

/** Recipes that depend, directly or not, on any of the given ones. The given ones included. */
export function dependentsOf(catalog: PlanCatalog, ids: Iterable<string>): Set<string> {
  const roots = new Set(ids);
  const out = new Set<string>();
  for (const recipe of catalog.recipes) {
    if ((catalog.closures.get(recipe.id) ?? []).some((id) => roots.has(id))) out.add(recipe.id);
  }
  return out;
}

export interface VersionSource {
  headSha: string | null;
  settingsHash: string;
  directoryHash: string | null;
  /** The moment the run's fingerprints are computed against. */
  clock: Date;
}

export function inputVersions(source: VersionSource): InputVersions {
  const versions: InputVersions = { settings: source.settingsHash, clock: source.clock.toISOString().slice(0, 10), now: source.clock };
  if (source.headSha !== null) versions.content = source.headSha;
  if (source.directoryHash !== null) versions.org = source.directoryHash;
  return versions;
}

export function fingerprints(catalog: PlanCatalog, source: VersionSource, descriptorHash: string): Map<string, string> {
  return fingerprintRepository(catalog.recipes, inputVersions(source), descriptorHash, catalog.bases);
}

export const ALL_INPUTS: InputKind[] = ["content", "settings", "org", "external", "clock"];

export interface RepositoryFacts {
  name: string;
  full_name: string;
  visibility: string;
  default_branch: string | null;
  topics: string[];
  languages: string[];
  attributes: RepoInfo["attributes"];
}

/** What a recipe sees as `ctx.repo`, rebuilt from the inventory row exactly as it was hashed. */
export function repoInfoFromRow(provider: string, row: RepositoryFacts, headSha: string | null): RepoInfo {
  const info: RepoInfo = {
    name: row.name,
    fullName: row.full_name,
    provider: provider as ProviderId,
    visibility: row.visibility,
    topics: [...row.topics].sort(),
    languages: [...row.languages],
    attributes: row.attributes,
  };
  if (row.default_branch !== null) info.defaultBranch = row.default_branch;
  if (headSha !== null) info.headSha = headSha;
  return info;
}

export type { NormalizedSettings, OrgDirectory };
