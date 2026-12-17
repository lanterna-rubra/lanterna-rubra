import {
  type AppliedEnforcement,
  effectiveStatus,
  type Exemption,
  type ExemptionIndex,
  type FingerprintRecipe,
  fingerprintRepository,
  implicitlyApplied,
  implicitPolicy,
  indexExemptions,
  type InputKind,
  type InputVersions,
  type NormalizedSettings,
  orderPolicies,
  type OrgDirectory,
  type Policy,
  type ProviderId,
  recipeFingerprintBase,
  type RepoInfo,
  type Resolution,
  resolvedParams,
  resolveMatched,
  type ScoringRules,
  selectorMatches,
  type Status,
  weightOf,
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
  /** True when the control repo has no policies: every recipe is enforced everywhere. */
  implicit: boolean;
  /** In the order they are applied: ascending priority. */
  policies: Policy[];
  exemptions: Exemption[];
  exemptionIndex: ExemptionIndex;
  /** What the policies make of a repository. Computed once per distinct set of matching policies. */
  resolve(repo: RepoInfo): ResolvedPlan;
}

/** The policies applied to the repositories that the same policies match. */
export interface ResolvedPlan {
  resolution: Resolution;
  /** The recipes evaluated there — applied, and implied by an applied one — in dependency order. */
  ids: string[];
  members: Set<string>;
  /** Fingerprint bases with the resolved parameters. */
  bases: Map<string, string>;
  /** Parameter values by recipe id, as the sandbox takes them. */
  params: Record<string, unknown>;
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
      // The default parameters; they are part of the digest. What a policy sets instead enters
      // the fingerprint base of the repositories that policy matches (`resolve`).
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
  const bases = new Map(recipes.map((recipe) => [recipe.id, recipeFingerprintBase(recipe)]));

  // A version built before policies existed, or from a control repo without any, is evaluated
  // as before: every recipe of the standard catalog and of the control repo's own, enforced,
  // everywhere, with default parameters. A package's recipe waits for a policy to name it.
  const implicit = version.governance === null || version.governance.implicit;
  const policies = implicit
    ? [implicitPolicy(implicitlyApplied(recipes.map((recipe) => recipe.stored)))]
    : orderPolicies(version.governance?.policies ?? []);
  const exemptions = version.governance?.exemptions ?? [];
  const resolved = new Map<string, ResolvedPlan>();
  const resolve = (repo: RepoInfo): ResolvedPlan => {
    const matched = policies.filter((policy) => selectorMatches(policy.selector, repo));
    const key = matched.map((policy) => policy.name).join("\n");
    let plan = resolved.get(key);
    if (!plan) {
      const resolution = resolveMatched(matched, recipes);
      const members = new Set([...resolution.applied.keys(), ...resolution.implied]);
      const params = resolvedParams(resolution);
      const own = new Map(bases);
      for (const [id, value] of Object.entries(params)) {
        const recipe = byId.get(id);
        if (recipe) own.set(id, recipeFingerprintBase({ digest: recipe.digest, params: value }));
      }
      plan = {
        resolution,
        ids: recipes.filter((recipe) => members.has(recipe.id)).map((recipe) => recipe.id),
        members,
        bases: own,
        params,
      };
      resolved.set(key, plan);
    }
    return plan;
  };
  return {
    id: version.id,
    recipes,
    byId,
    bases,
    closures,
    needsContent,
    implicit,
    policies,
    exemptions,
    exemptionIndex: indexExemptions(exemptions),
    resolve,
  };
}

/** What policies and exemptions make of one result. Derived, never part of a fingerprint. */
export interface Governed {
  effective: Status;
  enforcement: AppliedEnforcement | null;
  weight: number | null;
  policy: string | null;
  exemptionId: string | null;
}

/**
 * The one place a raw status becomes an effective one on the server. The worker calls it for
 * what it has just evaluated and the effective-status stage for everything else, so the two
 * cannot disagree.
 */
export function govern(
  catalog: PlanCatalog,
  resolved: ResolvedPlan,
  exemptions: ReadonlyMap<string, Exemption>,
  rules: ScoringRules,
  recipeId: string,
  raw: Status,
): Governed {
  const applied = resolved.resolution.applied.get(recipeId);
  const recipe = catalog.byId.get(recipeId);
  if (!applied || !recipe) return { effective: raw, enforcement: null, weight: null, policy: null, exemptionId: null };
  const exemption = exemptions.get(recipeId);
  const effective = effectiveStatus(raw, exemption !== undefined);
  return {
    effective,
    enforcement: applied.enforcement,
    weight: weightOf({ severity: recipe.manifest.severity, ...(applied.weight === undefined ? {} : { weight: applied.weight }) }, rules),
    policy: applied.policy,
    // Named only where it changes something: an exemption over a blocked result exempts nothing.
    exemptionId: effective === "exempt" ? (exemption as Exemption).id : null,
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

/** Fingerprints of every recipe of the catalog for one repository, with the parameters its policies set. */
export function fingerprints(
  catalog: PlanCatalog,
  source: VersionSource,
  descriptorHash: string,
  resolved?: ResolvedPlan,
): Map<string, string> {
  return fingerprintRepository(catalog.recipes, inputVersions(source), descriptorHash, resolved?.bases ?? catalog.bases);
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
