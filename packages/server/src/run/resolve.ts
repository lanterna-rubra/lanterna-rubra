/**
 * The effective-status stage of a run, and what follows from it.
 *
 * After evaluation, every result is given what the policies and exemptions of the catalog
 * version make of it on the run's day: its enforcement, its weight, the policy that decided,
 * and the status that counts. From those follow findings and the repository's score.
 *
 * None of this needs a repository's content or a call to a provider, and none of it is part of
 * a fingerprint: promoting a recipe, changing a weight or letting an exemption expire changes
 * what is stored here without evaluating anything. The stage runs in every run, and looks only
 * at repositories where something it depends on changed.
 */
import {
  type Exemption,
  exemptionActive,
  exemptionCoverage,
  hashOf,
  type Policy,
  type ScoredResult,
  scoreRepository,
  type ScoringRules,
  type Severity,
  type Status,
} from "@lanterna-rubra/core";
import {
  addAnnotations,
  applyFindings,
  applyGoverned,
  audit,
  type CatalogVersion,
  closeOutOfScope,
  type Db,
  type FindingChanges,
  type FindingCloseReason,
  loadGovernedPairs,
  loadOpenFindings,
  type NewAnnotation,
  type PairRetirement,
  type PairUpdate,
  type ScoreWrite,
  syncExemptions,
  writeScores,
} from "@lanterna-rubra/store";

import { govern, type PlanCatalog, repoInfoFromRow } from "../catalog/plan.ts";

export interface ResolveInput {
  runId: number;
  catalog: PlanCatalog;
  version: CatalogVersion;
  /** The version the previous completed run used, to tell what this one changed. */
  previous?: CatalogVersion;
  scoring: ScoringRules;
  previousScoring?: ScoringRules;
  /** The run's day, `YYYY-MM-DD`, in the schedule's time zone. */
  today: string;
  at: Date;
  /** Called between pages; throws to leave the stage where it is. */
  checkpoint?: () => void;
}

export interface ResolveResult {
  repositories: number;
  /** Repositories whose statuses and score were derived again. */
  derived: number;
  pairs: number;
  updated: number;
  retired: number;
  transitions: number;
  findingsOpened: number;
  findingsClosed: number;
  regressions: number;
  scored: number;
  unscored: number;
  exemptions: { defined: number; active: number; begun: number; ended: number; unmatched: number };
  annotations: number;
  /** What someone should look at: an exemption in effect that matches no repository in scope. */
  warnings: string[];
}

/** How many warnings a run spells out; beyond that it says how many more there are. */
const WARNINGS_SHOWN = 25;

const PAGE = 1000;

const CLOSES: Partial<Record<Status, FindingCloseReason>> = { pass: "fixed", exempt: "exempted", not_applicable: "not_applicable" };

export async function resolveRun(db: Db, input: ResolveInput): Promise<ResolveResult> {
  const { catalog, scoring, today, at } = input;
  const sync = await syncExemptions(
    db,
    { id: input.version.id, controlCommit: input.version.controlCommit, exemptions: catalog.exemptions },
    at,
  );
  const result: ResolveResult = {
    repositories: 0,
    derived: 0,
    pairs: 0,
    updated: 0,
    retired: 0,
    transitions: 0,
    findingsOpened: 0,
    findingsClosed: 0,
    regressions: 0,
    scored: 0,
    unscored: 0,
    exemptions: {
      defined: catalog.exemptions.length,
      active: catalog.exemptions.filter((exemption) => exemptionActive(exemption, today)).length,
      begun: sync.begun.length,
      ended: sync.ended.length,
      unmatched: 0,
    },
    annotations: 0,
    warnings: [],
  };
  const coverage = exemptionCoverage(catalog.exemptions, today);

  const outOfScope = await db.transaction().execute((tx) => closeOutOfScope(tx, input.runId, at));
  result.findingsClosed += outOfScope.findingsClosed;

  const providers = new Map((await db.selectFrom("connection").select(["id", "provider"]).execute()).map((row) => [row.id, row.provider]));
  const scoringKey = hashOf(scoring);

  for (let after = 0; ;) {
    input.checkpoint?.();
    const repositories = await db
      .selectFrom("repository")
      .leftJoin("repository_score", "repository_score.repository_id", "repository.id")
      .select([
        "repository.id",
        "repository.connection_id",
        "repository.head_sha",
        "repository.name",
        "repository.full_name",
        "repository.visibility",
        "repository.default_branch",
        "repository.topics",
        "repository.languages",
        "repository.attributes",
        "repository_score.governance_key",
        "repository_score.dirty",
        "repository_score.score",
      ])
      .where("repository.in_scope", "=", true)
      .where("repository.id", ">", after)
      .orderBy("repository.id")
      .limit(PAGE)
      .execute();
    if (repositories.length === 0) break;
    after = (repositories.at(-1) as { id: number }).id;
    result.repositories += repositories.length;

    // What each repository's derived columns depend on, besides its raw results. Where that is
    // what it was and no result was written since, there is nothing to derive.
    const work = [];
    for (const repository of repositories) {
      const repo = repoInfoFromRow(providers.get(repository.connection_id) ?? "", repository, repository.head_sha);
      coverage.see(repo);
      const resolved = catalog.resolve(repo);
      const exemptions = catalog.exemptionIndex.for(repo, today);
      const exempted = exemptions.size === 0 ? "" : hashOf([...exemptions].map(([recipe, exemption]) => [recipe, exemption.id]).sort());
      const key = `${resolved.resolution.key}:${scoringKey}:${exempted}`;
      if (repository.dirty === false && repository.governance_key === key) {
        if (repository.score === null) result.unscored++;
        else result.scored++;
        continue;
      }
      work.push({ repository, resolved, exemptions, key });
    }
    if (work.length > 0) {
      const ids = work.map((item) => item.repository.id);
      const pairs = await loadGovernedPairs(db, ids);
      const open = await loadOpenFindings(db, ids);
      const updates: PairUpdate[] = [];
      const retired: PairRetirement[] = [];
      const opened: Array<FindingChanges["opened"][number]> = [];
      const closed: Array<FindingChanges["closed"][number]> = [];
      const changed: Array<FindingChanges["enforcement"][number]> = [];
      const scores: ScoreWrite[] = [];

      for (const { repository, resolved, exemptions, key } of work) {
        const scored: ScoredResult[] = [];
        for (const pair of pairs.get(repository.id) ?? []) {
          result.pairs++;
          const finding = open.get(`${repository.id}\n${pair.recipe_id}`);
          if (!resolved.members.has(pair.recipe_id)) {
            // No policy applies the recipe here any more, and nothing applied depends on it.
            retired.push({
              repositoryId: repository.id,
              recipeId: pair.recipe_id,
              from: pair.effective_status,
              headSha: pair.head_sha,
              recipeDigest: pair.recipe_digest,
            });
            if (finding) closed.push({ id: finding.id, reason: "not_applied", at });
            continue;
          }
          const governed = govern(catalog, resolved, exemptions, scoring, pair.recipe_id, pair.raw_status as Status);
          const moved = governed.effective !== pair.effective_status;
          if (
            moved ||
            governed.enforcement !== pair.enforcement ||
            governed.weight !== pair.weight ||
            governed.policy !== pair.policy ||
            governed.exemptionId !== pair.exemption_id
          ) {
            const update: PairUpdate = {
              repositoryId: repository.id,
              recipeId: pair.recipe_id,
              ...governed,
              from: pair.effective_status,
              headSha: pair.head_sha,
              recipeDigest: pair.recipe_digest,
            };
            // The raw status did not change here: only an exemption beginning or ending moves the effective one.
            if (moved) update.cause = governed.effective === "exempt" ? "exemption" : "exemption_ended";
            updates.push(update);
          }
          // Since when the status is what it is: now, if this stage changed it.
          const since = moved ? at : pair.since;
          if (finding) {
            const reason = governed.enforcement === null ? "not_applied" : CLOSES[governed.effective];
            // `error` and `blocked` close nothing: nothing is known to have been fixed.
            if (reason) closed.push({ id: finding.id, reason, at: reason === "not_applied" ? at : since });
            else if (finding.enforcement !== governed.enforcement && governed.enforcement !== null) {
              changed.push({ id: finding.id, enforcement: governed.enforcement });
            }
          } else if (governed.enforcement !== null && governed.effective === "fail") {
            opened.push({ repositoryId: repository.id, recipeId: pair.recipe_id, enforcement: governed.enforcement, at: since });
          }
          if (governed.enforcement !== null) {
            scored.push({
              status: governed.effective,
              enforcement: governed.enforcement,
              severity: catalog.byId.get(pair.recipe_id)?.manifest.severity as Severity,
              weight: governed.weight as number,
            });
          }
        }
        const score = scoreRepository(scored, scoring);
        if (score.score === null) result.unscored++;
        else result.scored++;
        scores.push({
          repositoryId: repository.id,
          score: score.score,
          grade: score.grade,
          capped: score.capped,
          passedWeight: score.passedWeight,
          failedWeight: score.failedWeight,
          criticalFailures: score.criticalFailures,
          enforced: score.enforced,
          advisory: score.advisory,
          policies: resolved.resolution.matched,
          governanceKey: key,
        });
      }

      // A page is one fact: its statuses, findings and scores are stored together or not at all,
      // and a page that was stored is not looked at again when the stage is resumed.
      const written = await db.transaction().execute(async (tx) => {
        const { transitions } = await applyGoverned(tx, { runId: input.runId, at, updates, retired });
        const { regressions } = await applyFindings(tx, { runId: input.runId, opened, closed, enforcement: changed });
        await writeScores(tx, input.runId, at, scores);
        return { transitions, regressions };
      });
      result.derived += work.length;
      result.updated += updates.length;
      result.retired += retired.length;
      result.transitions += written.transitions;
      result.regressions += written.regressions;
      result.findingsOpened += opened.length;
      result.findingsClosed += closed.length;
    }
    if (repositories.length < PAGE) break;
  }

  const uncovered = coverage.uncovered().sort((a, b) => a.id.localeCompare(b.id));
  result.exemptions.unmatched = uncovered.length;
  result.warnings = uncovered
    .slice(0, WARNINGS_SHOWN)
    .map((exemption) => `Exemption "${exemption.id}" of ${exemption.recipe} matches no repository in scope: it excuses nothing.`);
  if (uncovered.length > WARNINGS_SHOWN)
    result.warnings.push(`… and ${uncovered.length - WARNINGS_SHOWN} more exemptions that match no repository.`);

  result.annotations = await annotate(db, input, sync);
  return result;
}

// ---------------------------------------------------------------------------------------------
// What a catalog version changed
// ---------------------------------------------------------------------------------------------

const RANK = { off: 0, advisory: 1, enforced: 2 } as const;

/**
 * What differs between two catalog versions, as annotations for the day the later one took
 * effect: the explanations a chart needs next to a step in a line.
 */
export function catalogChanges(
  previous: CatalogVersion,
  current: CatalogVersion,
  scoring: [ScoringRules | undefined, ScoringRules],
  day: string,
): NewAnnotation[] {
  const out: NewAnnotation[] = [];
  const add = (kind: string, subject: string, detail: Record<string, unknown> = {}) =>
    out.push({ key: `catalog:${current.id}:${kind}:${subject}`, day, catalogVersionId: current.id, kind, subject, detail });

  const before = new Map(previous.recipes.map((recipe) => [recipe.id, recipe]));
  const after = new Map(current.recipes.map((recipe) => [recipe.id, recipe]));
  for (const [id, recipe] of after) {
    const earlier = before.get(id);
    if (!earlier) add("recipe_added", id, { version: recipe.version });
    else if (earlier.digest !== recipe.digest) add("recipe_changed", id, { from: earlier.version, to: recipe.version });
  }
  for (const id of before.keys()) if (!after.has(id)) add("recipe_removed", id);

  // A version without policies of its own is not compared entry by entry: it says one thing.
  const implicit = (version: CatalogVersion) => version.governance === null || version.governance.implicit;
  const policies = (version: CatalogVersion) =>
    new Map<string, Policy>((implicit(version) ? [] : (version.governance?.policies ?? [])).map((policy) => [policy.name, policy]));
  if (implicit(previous) !== implicit(current)) add(implicit(current) ? "policies_removed" : "policies_introduced", "policies");
  const was = policies(previous);
  const now = policies(current);
  for (const [name, policy] of now) {
    const earlier = was.get(name);
    if (!earlier) {
      if (!implicit(previous)) add("policy_added", name, { recipes: policy.recipes.length });
      continue;
    }
    const old = new Map(earlier.recipes.map((entry) => [entry.id, entry]));
    const promoted: unknown[] = [];
    const demoted: unknown[] = [];
    const weights: unknown[] = [];
    const parameters: string[] = [];
    for (const entry of policy.recipes) {
      const from = old.get(entry.id);
      const rank = RANK[from?.enforcement ?? "off"];
      if (RANK[entry.enforcement] > rank) promoted.push({ recipe: entry.id, from: from?.enforcement ?? null, to: entry.enforcement });
      if (RANK[entry.enforcement] < rank) demoted.push({ recipe: entry.id, from: from?.enforcement ?? null, to: entry.enforcement });
      if (from && from.weight !== entry.weight) weights.push({ recipe: entry.id, from: from.weight ?? null, to: entry.weight ?? null });
      if (from && hashOf(from.params ?? null) !== hashOf(entry.params ?? null)) parameters.push(entry.id);
    }
    const current = new Set(policy.recipes.map((entry) => entry.id));
    for (const entry of earlier.recipes) {
      if (!current.has(entry.id) && entry.enforcement !== "off") demoted.push({ recipe: entry.id, from: entry.enforcement, to: null });
    }
    const selector = hashOf(earlier.selector) !== hashOf(policy.selector);
    const priority = earlier.priority !== policy.priority;
    if (promoted.length + demoted.length + weights.length + parameters.length > 0 || selector || priority) {
      add("policy_changed", name, {
        ...(promoted.length > 0 ? { promoted } : {}),
        ...(demoted.length > 0 ? { demoted } : {}),
        ...(weights.length > 0 ? { weights } : {}),
        ...(parameters.length > 0 ? { parameters } : {}),
        ...(selector ? { selector: true } : {}),
        ...(priority ? { priority: { from: earlier.priority, to: policy.priority } } : {}),
      });
    }
  }
  for (const name of was.keys()) if (!now.has(name) && !implicit(current)) add("policy_removed", name);

  if (scoring[0] !== undefined && hashOf(scoring[0]) !== hashOf(scoring[1]))
    add("scoring_changed", "scoring", { from: scoring[0], to: scoring[1] });

  const exempted = (version: CatalogVersion) =>
    new Map<string, Exemption>((version.governance?.exemptions ?? []).map((exemption) => [exemption.id, exemption]));
  const had = exempted(previous);
  const has = exempted(current);
  const about = (exemption: Exemption) => ({
    recipe: exemption.recipe,
    repos: exemption.repos,
    reason: exemption.reason,
    ...(exemption.expires !== undefined ? { expires: exemption.expires } : {}),
    ...(exemption.permanent ? { permanent: true } : {}),
    ...(exemption.ticket !== undefined ? { ticket: exemption.ticket } : {}),
  });
  for (const [id, exemption] of has) {
    const earlier = had.get(id);
    if (!earlier) add("exemption_begun", id, about(exemption));
    else if (earlier.expires !== exemption.expires || earlier.permanent !== exemption.permanent) {
      add("exemption_extended", id, { ...about(exemption), from: earlier.permanent ? "permanent" : (earlier.expires ?? null) });
    }
  }
  for (const [id, exemption] of had) if (!has.has(id)) add("exemption_ended", id, about(exemption));
  return out;
}

/**
 * Record what this run's catalog version changed, and which exemptions ran out since. Each is
 * written once however often the stage runs, and each change of policies or exemptions is also
 * in the audit log, attributed to the commit that made it.
 */
async function annotate(db: Db, input: ResolveInput, sync: { begun: string[] }): Promise<number> {
  const annotations: NewAnnotation[] = [];
  const first = input.previous === undefined;
  if (input.previous !== undefined && input.previous.id !== input.version.id) {
    annotations.push(...catalogChanges(input.previous, input.version, [input.previousScoring, input.scoring], input.today));
  } else if (first) {
    // Nothing to compare with: the exemptions the first version carries have all begun.
    const byId = new Map(input.catalog.exemptions.map((exemption) => [exemption.id, exemption]));
    for (const id of sync.begun) {
      const exemption = byId.get(id);
      if (!exemption) continue;
      annotations.push({
        key: `catalog:${input.version.id}:exemption_begun:${id}`,
        day: input.today,
        catalogVersionId: input.version.id,
        kind: "exemption_begun",
        subject: id,
        detail: { recipe: exemption.recipe, repos: exemption.repos, reason: exemption.reason, expires: exemption.expires ?? null },
      });
    }
  }
  // An exemption that ran out did so without anyone committing anything.
  for (const exemption of input.catalog.exemptions) {
    if (exemption.permanent || exemption.expires === undefined || exemption.expires >= input.today) continue;
    const next = new Date(`${exemption.expires}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    annotations.push({
      key: `exemption_expired:${exemption.id}:${exemption.expires}`,
      day: next.toISOString().slice(0, 10),
      catalogVersionId: input.version.id,
      kind: "exemption_expired",
      subject: exemption.id,
      detail: { recipe: exemption.recipe, repos: exemption.repos, expired: exemption.expires },
    });
  }
  const added = await addAnnotations(db, annotations);
  const actor = input.version.controlCommit === null ? "control-repo" : `commit:${input.version.controlCommit}`;
  for (const annotation of added) {
    if (annotation.kind.startsWith("recipe_")) continue;
    await audit(db, {
      actor: annotation.kind === "exemption_expired" ? "system" : actor,
      action: `catalog.${annotation.kind}`,
      resourceType: annotation.kind.startsWith("exemption")
        ? "exemption"
        : annotation.kind.startsWith("polic")
          ? "policy"
          : "configuration",
      resourceId: annotation.subject,
      detail: { catalogVersionId: input.version.id, ...annotation.detail },
    });
  }
  return added.length;
}
