/**
 * Policies and exemptions: which recipes apply to a repository, how much each counts, and which
 * failures are excused (SPEC §7.2, §7.3).
 *
 * Everything here is a pure function of what the inventory knows about a repository. Nothing
 * reads repository content, and nothing here enters a fingerprint except the resolved
 * parameters — so promoting a recipe, changing a weight or letting an exemption expire never
 * causes an evaluation.
 */
import { canonicalJson, sha256Hex } from "./canonical.ts";
import type { AttributeMatch, AttributeValue, RepoInfo, Status } from "./model/index.ts";

export const ENFORCEMENTS = ["off", "advisory", "enforced"] as const;
export type Enforcement = (typeof ENFORCEMENTS)[number];
/** The enforcement of a recipe that is evaluated: `off` never reaches a result. */
export type AppliedEnforcement = Exclude<Enforcement, "off">;

export const FIX_MODES = ["disabled", "manual", "auto"] as const;
export type FixMode = (typeof FIX_MODES)[number];

/** Which repositories something is about. Every listed attribute must match; `exclude` wins. */
export interface Selector {
  /** A value, or a list of accepted values. A list-valued attribute matches when it contains one of them. */
  attributes?: Record<string, AttributeMatch>;
  /** Repository references (`<provider>:<owner>/<name>`, globs allowed) that are left out. */
  exclude?: Array<{ repo: string }>;
}

export interface PolicyEntry {
  id: string;
  enforcement: Enforcement;
  /** As written in the policy; validated against the recipe's schema when the catalog is built. */
  params?: unknown;
  /** Replaces the weight derived from the recipe's severity. */
  weight?: number;
  /** Recorded now, acted on when fixes exist. */
  fixMode?: FixMode;
}

export interface Policy {
  name: string;
  priority: number;
  description?: string;
  selector: Selector;
  recipes: PolicyEntry[];
  /** Path in the control repo, for messages. */
  file?: string;
}

export interface Exemption {
  /** Stable across edits of the reason and the date: the given name, or a hash of what is exempted. */
  id: string;
  recipe: string;
  /** Repository references with globs, or a selector. */
  repos: string[] | Selector;
  reason: string;
  ticket?: string;
  /** Last day the exemption applies, `YYYY-MM-DD`. Absent only when permanent. */
  expires?: string;
  permanent: boolean;
  file?: string;
}

/** The attributes selectors and `appliesTo` match against: built-in ones, then the inventory's. */
export function repositoryAttributes(repo: RepoInfo): Record<string, AttributeValue | undefined> {
  return {
    provider: repo.provider,
    name: repo.name,
    full_name: repo.fullName,
    default_branch: repo.defaultBranch,
    visibility: repo.visibility,
    topics: repo.topics,
    languages: repo.languages,
    ...repo.attributes,
  };
}

export function attributeMatches(actual: AttributeValue | undefined, wanted: AttributeMatch): boolean {
  if (actual === undefined) return false;
  const accepted = (Array.isArray(wanted) ? wanted : [wanted]).map(String);
  const present = (Array.isArray(actual) ? actual : [actual]).map(String);
  return present.some((value) => accepted.includes(value));
}

/** How a repository is named in `exclude` and in an exemption's `repos`. */
export function repositoryReference(repo: Pick<RepoInfo, "provider" | "fullName">): string {
  return `${repo.provider}:${repo.fullName}`;
}

const globs = new Map<string, Bun.Glob>();

/**
 * Whether a reference pattern names the repository. Names are compared without regard to case,
 * as the providers do. A local checkout has no provider, so there the name alone decides.
 */
export function referenceMatches(pattern: string, repo: Pick<RepoInfo, "provider" | "fullName">): boolean {
  const wanted = pattern.trim().toLowerCase();
  let glob = globs.get(wanted);
  if (!glob) {
    glob = new Bun.Glob(wanted);
    globs.set(wanted, glob);
  }
  const fullName = repo.fullName.toLowerCase();
  if (glob.match(`${repo.provider}:${fullName}`)) return true;
  if (repo.provider !== "local") return false;
  // The checkout's directory name against the pattern's repository name, with or without its owner.
  const separator = wanted.indexOf(":");
  const name = separator < 0 ? wanted : wanted.slice(separator + 1);
  const local = fullName.split("/").at(-1) as string;
  return [name, name.split("/").at(-1) as string].some(
    (pattern) => new Bun.Glob(pattern).match(fullName) || new Bun.Glob(pattern).match(local),
  );
}

export function selectorMatches(selector: Selector, repo: RepoInfo): boolean {
  if (selector.exclude?.some((item) => referenceMatches(item.repo, repo))) return false;
  const wanted = Object.entries(selector.attributes ?? {});
  if (wanted.length === 0) return true;
  const attributes = repositoryAttributes(repo);
  return wanted.every(([key, value]) => attributeMatches(attributes[key], value));
}

// ---------------------------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------------------------

export interface AppliedRecipe {
  id: string;
  enforcement: AppliedEnforcement;
  /** Parameters as the winning entry wrote them; undefined means the recipe's defaults. */
  params?: unknown;
  weight?: number;
  fixMode: FixMode;
  /** The policy whose entry won. */
  policy: string;
}

/** What the policies say about one repository. */
export interface Resolution {
  /** Names of the policies that match, lowest priority first. */
  matched: string[];
  /** Recipes a policy applies, by id. */
  applied: Map<string, AppliedRecipe>;
  /**
   * Recipes no policy applies but an applied recipe depends on: evaluated with their defaults,
   * because the dependent cannot be evaluated without them, and counted nowhere.
   */
  implied: string[];
  /** Identifies the outcome: two repositories with the same key are treated alike. */
  key: string;
}

/** What resolution needs to know about the catalog. */
export interface ResolvableRecipe {
  id: string;
  dependsOn: readonly string[];
}

/** The name of the policy that stands in when a control repo has none. */
export const IMPLICIT_POLICY = "(every recipe)";

/**
 * The policy of a control repo that has no policies: every recipe of the standard catalog and
 * of the control repo's own, enforced, on every repository, with default parameters. The
 * recipes of a package are not among them — give this the ids that are (`implicitlyApplied`):
 * naming a package must not by itself change what is evaluated.
 */
export function implicitPolicy(recipeIds: readonly string[]): Policy {
  return {
    name: IMPLICIT_POLICY,
    priority: 0,
    selector: {},
    recipes: [...recipeIds].sort().map((id) => ({ id, enforcement: "enforced" as const })),
  };
}

/** The ids the implicit policy covers, of a catalog's recipes: all but those that came from a package. */
export function implicitlyApplied(recipes: readonly { id: string; origin: string }[]): string[] {
  return recipes.filter((recipe) => recipe.origin !== "package").map((recipe) => recipe.id);
}

/** Policies in the order they are applied: ascending priority, then name, so that ties are stable. */
export function orderPolicies(policies: readonly Policy[]): Policy[] {
  return [...policies].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
}

/**
 * Apply policies to a repository: for each recipe, the entry of the highest-priority matching
 * policy wins as a whole. A recipe no matching policy mentions is not applied; one whose winning
 * entry says `off` is not applied either. Recipes absent from the catalog are ignored — the
 * catalog build has already refused them.
 */
export function resolvePolicies(policies: readonly Policy[], repo: RepoInfo, catalog: readonly ResolvableRecipe[]): Resolution {
  return resolveMatched(
    orderPolicies(policies).filter((policy) => selectorMatches(policy.selector, repo)),
    catalog,
  );
}

/** The second half of `resolvePolicies`, for a caller that already knows which policies match. */
export function resolveMatched(matched: readonly Policy[], catalog: readonly ResolvableRecipe[]): Resolution {
  const byId = new Map(catalog.map((recipe) => [recipe.id, recipe]));
  const winners = new Map<string, { entry: PolicyEntry; policy: string }>();
  for (const policy of matched) {
    for (const entry of policy.recipes) {
      if (byId.has(entry.id)) winners.set(entry.id, { entry, policy: policy.name });
    }
  }
  const applied = new Map<string, AppliedRecipe>();
  for (const id of [...winners.keys()].sort()) {
    const { entry, policy } = winners.get(id) as { entry: PolicyEntry; policy: string };
    if (entry.enforcement === "off") continue;
    const recipe: AppliedRecipe = { id, enforcement: entry.enforcement, fixMode: entry.fixMode ?? "manual", policy };
    if (entry.params !== undefined) recipe.params = entry.params;
    if (entry.weight !== undefined) recipe.weight = entry.weight;
    applied.set(id, recipe);
  }
  const implied = new Set<string>();
  const visit = (id: string) => {
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (applied.has(dep) || implied.has(dep) || !byId.has(dep)) continue;
      implied.add(dep);
      visit(dep);
    }
  };
  for (const id of applied.keys()) visit(id);
  const key = sha256Hex(
    canonicalJson({
      applied: [...applied.values()].map((recipe) => [
        recipe.id,
        recipe.enforcement,
        recipe.params ?? null,
        recipe.weight ?? null,
        recipe.fixMode,
        recipe.policy,
      ]),
      implied: [...implied].sort(),
    }),
  );
  return { matched: matched.map((policy) => policy.name), applied, implied: [...implied].sort(), key };
}

/** Parameter values by recipe id, as `evaluateRepository` takes them. */
export function resolvedParams(resolution: Resolution): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const recipe of resolution.applied.values()) if (recipe.params !== undefined) params[recipe.id] = recipe.params;
  return params;
}

// ---------------------------------------------------------------------------------------------
// Exemptions
// ---------------------------------------------------------------------------------------------

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` of a moment, in a time zone. Days, not instants, are what exemptions and snapshots are about. */
export function calendarDay(moment: Date, timeZone = "UTC"): string {
  // The Swedish locale writes dates as ISO 8601.
  return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(moment);
}

/** Whole days from one calendar day to another; negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== "string" || !DAY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Whether an exemption still applies on a day. Its last day is `expires` itself. */
export function exemptionActive(exemption: Pick<Exemption, "expires" | "permanent">, today: string): boolean {
  return exemption.permanent || (exemption.expires !== undefined && today <= exemption.expires);
}

export function exemptionCovers(exemption: Pick<Exemption, "repos">, repo: RepoInfo): boolean {
  return Array.isArray(exemption.repos)
    ? exemption.repos.some((pattern) => referenceMatches(pattern, repo))
    : selectorMatches(exemption.repos, repo);
}

/**
 * The active exemptions that cover a repository, by recipe id. When several cover the same
 * recipe, the one that lasts longest is the one reported.
 */
export function exemptionsFor(exemptions: readonly Exemption[], repo: RepoInfo, today: string): Map<string, Exemption> {
  const out = new Map<string, Exemption>();
  const lasts = (exemption: Exemption) => (exemption.permanent ? "9999-12-31" : (exemption.expires ?? ""));
  for (const exemption of exemptions) {
    if (!exemptionActive(exemption, today) || !exemptionCovers(exemption, repo)) continue;
    const current = out.get(exemption.recipe);
    if (!current || lasts(exemption) > lasts(current) || (lasts(exemption) === lasts(current) && exemption.id < current.id)) {
      out.set(exemption.recipe, exemption);
    }
  }
  return out;
}

/** Exemptions arranged for asking the same question about many repositories. */
export interface ExemptionIndex {
  readonly size: number;
  /** The active exemptions that cover a repository, by recipe id. The answer of `exemptionsFor`. */
  for(repo: RepoInfo, today: string): Map<string, Exemption>;
}

const GLOB = /[*?[\]{}!]/;

/**
 * Most exemptions name their repositories outright. Those are found by name; only the ones
 * written with a glob or a selector are tried against every repository.
 */
export function indexExemptions(exemptions: readonly Exemption[]): ExemptionIndex {
  const named = new Map<string, Exemption[]>();
  const general: Exemption[] = [];
  for (const exemption of exemptions) {
    const repos = exemption.repos;
    if (!Array.isArray(repos) || repos.some((pattern) => GLOB.test(pattern))) {
      general.push(exemption);
      continue;
    }
    for (const pattern of repos) {
      const key = pattern.trim().toLowerCase();
      const list = named.get(key);
      if (list) list.push(exemption);
      else named.set(key, [exemption]);
    }
  }
  let day = "";
  let active: Exemption[] = [];
  return {
    size: exemptions.length,
    for(repo, today) {
      // A checkout is matched by its name alone, which no index by reference can answer.
      if (repo.provider === "local") return exemptionsFor(exemptions, repo, today);
      if (today !== day) {
        day = today;
        active = general.filter((exemption) => exemptionActive(exemption, today));
      }
      const byName = named.get(repositoryReference(repo).toLowerCase());
      if (!byName && active.length === 0) return new Map();
      return exemptionsFor(byName ? [...byName, ...active] : active, repo, today);
    },
  };
}

/**
 * Which of the exemptions in effect cover none of the repositories it is shown (EXM2): an
 * exemption like that excuses nothing, and is usually a misspelt name or a repository that
 * was renamed. Asked the way the index is: a named repository by its name, the rest one by one
 * until each has found a repository.
 */
export function exemptionCoverage(
  exemptions: readonly Exemption[],
  today: string,
): { see(repo: RepoInfo): void; uncovered(): Exemption[] } {
  const active = exemptions.filter((exemption) => exemptionActive(exemption, today));
  const named = new Map<string, Exemption[]>();
  const pending = new Set<Exemption>();
  const covered = new Set<Exemption>();
  for (const exemption of active) {
    const repos = exemption.repos;
    if (!Array.isArray(repos) || repos.some((pattern) => GLOB.test(pattern))) {
      pending.add(exemption);
      continue;
    }
    for (const pattern of repos) {
      const key = pattern.trim().toLowerCase();
      const list = named.get(key);
      if (list) list.push(exemption);
      else named.set(key, [exemption]);
    }
  }
  return {
    see(repo) {
      for (const exemption of named.get(repositoryReference(repo).toLowerCase()) ?? []) covered.add(exemption);
      for (const exemption of pending) {
        if (!exemptionCovers(exemption, repo)) continue;
        covered.add(exemption);
        pending.delete(exemption);
      }
    },
    uncovered: () => active.filter((exemption) => !covered.has(exemption)),
  };
}

/**
 * The status that counts. An active exemption turns a conclusive result into `exempt`; a recipe
 * that did not apply, was blocked or could not be evaluated stays what it is, because the
 * exemption says nothing about those.
 */
export function effectiveStatus(raw: Status, exempt: boolean): Status {
  return exempt && (raw === "pass" || raw === "fail") ? "exempt" : raw;
}

/** The identity of an exemption that was not given a name: what it exempts, not why or until when. */
export function exemptionIdentity(recipe: string, repos: string[] | Selector): string {
  const target = Array.isArray(repos) ? [...repos].map((item) => item.trim().toLowerCase()).sort() : repos;
  return `x-${sha256Hex(canonicalJson({ recipe, target })).slice(0, 12)}`;
}
