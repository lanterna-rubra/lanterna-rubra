/**
 * Which fixes the engine opens by itself: who is a candidate, in which order they are taken,
 * and how many the limits allow. Nothing here talks to a provider or changes anything; the
 * remediation stage of a run acts on what this says, and the API shows it beforehand.
 */
import { type Selector, selectorMatches, SEVERITIES, type Severity } from "@lanterna-rubra/core";
import type { Configuration } from "@lanterna-rubra/declarative";
import { type CampaignRow, chunks, type EffectiveMode, effectiveMode, type Querier, remediatorRunning } from "@lanterna-rubra/store";
import { sql } from "kysely";

import { type PlanCatalog, repoInfoFromRow } from "../catalog/plan.ts";
import { fixBasis } from "./fixes.ts";

export interface Candidate {
  repositoryId: number;
  repository: string;
  connectionId: string;
  recipeId: string;
  findingId: number | null;
  severity: Severity;
  enforcement: "advisory" | "enforced";
  /** When its finding opened. */
  since: Date | null;
  /** The run that opened its finding. Findings a run opened together are equally old: their order is by repository. */
  sinceRun: number | null;
  /** The policy sets the recipe's fix mode to `auto` here, and nothing suspends it. */
  auto: boolean;
  /** Active campaigns that cover the pair, oldest first. */
  campaigns: number[];
  /** The policy whose entry decides the recipe here. */
  policy: string;
}

/** Why a failing pair with a fix is not a candidate, by how many. */
export interface NotCandidates {
  /** Neither `auto` nor covered by an active campaign: a person may propose the fix. */
  manual: number;
  /** The policy disables the fix here. */
  disabled: number;
  /** The connection cannot be written to. */
  readOnly: number;
  /** A fix for the pair is under way, or its pull request is open. */
  underWay: number;
  /** A pull request for it was declined, and the cool-down runs. */
  cooldown: number;
  /** `auto` is suspended for the recipe, and no campaign covers the pair. */
  suspended: number;
  /** The last fix was refused, and neither the repository nor the recipe changed since. */
  unchanged: number;
  /** A pull request for it was merged and the recipe still fails: another by itself would do no better. */
  withoutEffect: number;
}

export interface CandidateInput {
  plan: PlanCatalog;
  config: Configuration;
  /** The mode in effect of every connection. */
  modes: ReadonlyMap<string, EffectiveMode>;
  /** Campaigns that are active. */
  campaigns: readonly CampaignRow[];
  /** Recipes whose `auto` is suspended. */
  suspended: ReadonlySet<string>;
  now: Date;
  /** Only pairs of this recipe. */
  recipeId?: string;
}

/** What is left for a campaign to do. */
export interface CampaignLeft {
  /** Failing pairs it covers that a pull request can be opened for. */
  candidates: number;
  /** Failing pairs it covers that cannot have one just now: a fix is on its way, or the connection cannot be written to. */
  waiting: number;
}

export interface CandidateList {
  /** In the order they are taken (GRD2). */
  candidates: Candidate[];
  not: NotCandidates;
  /** By active campaign. One with nothing left and nothing waiting is complete. */
  campaigns: Map<number, CampaignLeft>;
}

const RANK = new Map<string, number>(SEVERITIES.map((severity, index) => [severity, index]));

/** The order in which candidates are taken: the same every time, so that it can be said beforehand. */
export function compareCandidates(a: Candidate, b: Candidate): number {
  return (
    (RANK.get(a.severity) ?? 9) - (RANK.get(b.severity) ?? 9) ||
    (a.enforcement === b.enforcement ? 0 : a.enforcement === "enforced" ? -1 : 1) ||
    (a.sinceRun ?? Number.MAX_SAFE_INTEGER) - (b.sinceRun ?? Number.MAX_SAFE_INTEGER) ||
    (a.repository < b.repository ? -1 : a.repository > b.repository ? 1 : 0) ||
    (a.recipeId < b.recipeId ? -1 : a.recipeId > b.recipeId ? 1 : 0)
  );
}

/**
 * Every pair a fix would be opened for by itself, were there no limits (GRD3): its effective
 * status is `fail`, its recipe has a fix that the policies allow and that `auto` or a campaign
 * asks for, the connection can be written to, no fix is under way, no cool-down runs, and the
 * last attempt did not already show that trying again changes nothing.
 */
export async function findCandidates(db: Querier, input: CandidateInput): Promise<CandidateList> {
  const { plan } = input;
  const not: NotCandidates = {
    manual: 0,
    disabled: 0,
    readOnly: 0,
    underWay: 0,
    cooldown: 0,
    suspended: 0,
    unchanged: 0,
    withoutEffect: 0,
  };
  const fixable = plan.recipes
    .filter((recipe) => recipe.manifest.hasFix && (input.recipeId === undefined || recipe.id === input.recipeId))
    .map((recipe) => recipe.id);
  const left = new Map<number, CampaignLeft>(input.campaigns.map((campaign) => [campaign.id, { candidates: 0, waiting: 0 }]));
  const tally = (ids: readonly number[], what: keyof CampaignLeft) => {
    for (const id of ids) (left.get(id) as CampaignLeft)[what]++;
  };
  if (fixable.length === 0) return { candidates: [], not, campaigns: left };

  const pairs = await sql<{
    repository_id: number;
    recipe_id: string;
    enforcement: "advisory" | "enforced";
    finding_id: number | null;
    opened_at: Date | null;
    opened_run_id: number | null;
    declined_until: Date | null;
    live: string | null;
  }>`
    select s.repository_id, s.recipe_id, s.enforcement, f.id as finding_id, f.opened_at, f.opened_run_id, f.declined_until,
      (select a.state from fix_attempt a where a.repository_id = s.repository_id and a.recipe_id = s.recipe_id and a.ended_at is null limit 1) as live
    from result_state s
    join repository r on r.id = s.repository_id
    left join finding f on f.repository_id = s.repository_id and f.recipe_id = s.recipe_id and f.closed_at is null
    where s.effective_status = 'fail' and s.enforcement is not null
      and s.recipe_id in (${sql.join(fixable)})
      and r.deleted_at is null and r.in_scope and not r.archived and r.head_sha is not null`.execute(db);
  if (pairs.rows.length === 0) return { candidates: [], not, campaigns: left };

  const repositories = new Map<number, Awaited<ReturnType<typeof loadRepositories>>[number]>();
  for (const row of await loadRepositories(db, [...new Set(pairs.rows.map((pair) => pair.repository_id))])) repositories.set(row.id, row);

  // The last fix that ended, for each pair: what trying again would repeat.
  const last = new Map<
    string,
    { state: string; effect: string | null; base_sha: string | null; fix_basis: string | null; recipe_digest: string | null }
  >();
  const ended = await sql<{
    repository_id: number;
    recipe_id: string;
    state: string;
    effect: string | null;
    base_sha: string | null;
    fix_basis: string | null;
    recipe_digest: string | null;
  }>`
    select distinct on (repository_id, recipe_id) repository_id, recipe_id, state, effect, base_sha, fix_basis, recipe_digest
    from fix_attempt
    where ended_at is not null and not preview_only and recipe_id in (${sql.join(fixable)})
    order by repository_id, recipe_id, id desc`.execute(db);
  for (const row of ended.rows) last.set(`${row.repository_id}\n${row.recipe_id}`, row);

  const candidates: Candidate[] = [];
  for (const pair of pairs.rows) {
    const repository = repositories.get(pair.repository_id);
    const recipe = plan.byId.get(pair.recipe_id);
    if (!repository || !recipe) continue;
    const info = repoInfoFromRow(repository.provider, repository, repository.head_sha);
    const resolved = plan.resolve(info);
    const applied = resolved.resolution.applied.get(pair.recipe_id);
    if (!applied) continue;
    if (applied.fixMode === "disabled") {
      not.disabled++;
      continue;
    }
    const campaigns = input.campaigns
      .filter((campaign) => campaign.recipe_id === pair.recipe_id && selectorMatches(campaign.selector as Selector, info))
      .map((campaign) => campaign.id);
    const wantsAuto = applied.fixMode === "auto";
    if (!wantsAuto && campaigns.length === 0) {
      not.manual++;
      continue;
    }
    if (input.modes.get(repository.connection_id)?.mode !== "read-write") {
      not.readOnly++;
      tally(campaigns, "waiting");
      continue;
    }
    if (pair.live !== null) {
      not.underWay++;
      // A repository with a pull request open has one: a campaign waits only for what is still on its way.
      if (pair.live !== "open") tally(campaigns, "waiting");
      continue;
    }
    if (pair.declined_until !== null && pair.declined_until.getTime() > input.now.getTime()) {
      not.cooldown++;
      continue;
    }
    const auto = wantsAuto && !input.suspended.has(pair.recipe_id);
    if (!auto && campaigns.length === 0) {
      not.suspended++;
      continue;
    }
    const before = last.get(`${pair.repository_id}\n${pair.recipe_id}`);
    if (before) {
      const sameRecipe =
        before.fix_basis !== null ? before.fix_basis === fixBasis(plan, resolved, pair.recipe_id) : before.recipe_digest === recipe.digest;
      const sameContent = before.base_sha === repository.head_sha;
      if (before.state === "merged" && before.effect === "none" && sameRecipe) {
        not.withoutEffect++;
        continue;
      }
      const refused =
        before.state === "rejected" || before.state === "failed" || (before.state === "dry_run" && input.config.remediation.dryRun);
      if (refused && sameRecipe && sameContent) {
        not.unchanged++;
        continue;
      }
    }
    candidates.push({
      repositoryId: pair.repository_id,
      repository: repository.full_name,
      connectionId: repository.connection_id,
      recipeId: pair.recipe_id,
      findingId: pair.finding_id,
      severity: recipe.manifest.severity as Severity,
      enforcement: pair.enforcement,
      since: pair.opened_at,
      sinceRun: pair.opened_run_id,
      auto,
      campaigns,
      policy: applied.policy,
    });
    tally(campaigns, "candidates");
  }
  candidates.sort(compareCandidates);
  return { candidates, not, campaigns: left };
}

async function loadRepositories(db: Querier, ids: readonly number[]) {
  const out = [];
  for (const batch of chunks(ids, 1000)) {
    out.push(
      ...(await db
        .selectFrom("repository")
        .innerJoin("connection", "connection.id", "repository.connection_id")
        .select([
          "repository.id",
          "repository.connection_id",
          "repository.name",
          "repository.full_name",
          "repository.visibility",
          "repository.default_branch",
          "repository.topics",
          "repository.languages",
          "repository.attributes",
          "repository.head_sha",
          "connection.provider",
        ])
        .where("repository.id", "in", batch)
        .execute()),
    );
  }
  return out;
}

/** What has been used of each limit: by this run so far, and in each repository now. */
export interface Used {
  /** New pull requests of this run, in all. */
  run: number;
  byRecipe: Map<string, number>;
  byCampaign: Map<number, number>;
  /** Pull requests of ours that are open or on their way, by repository. */
  byRepository: Map<number, number>;
  /** Recipes this run stopped trying: their fix was refused too often. */
  stopped: ReadonlySet<string>;
  /** Fixes of each recipe that this run refused. */
  rejected: ReadonlyMap<string, number>;
  /** Recipes of which this run has seen a fix hold. */
  proven: ReadonlySet<string>;
  /** Pairs this run has tried already. */
  tried: ReadonlySet<string>;
}

export interface Chosen extends Candidate {
  origin: "auto" | "campaign";
  campaignId?: number;
}

export interface Choice {
  chosen: Chosen[];
  /** Candidates left for a later run, by the limit that held each back. */
  held: { run: number; recipe: number; repository: number; campaignRate: number; stopped: number };
}

/**
 * With `probe`, what one round of a run takes: the same, except that a recipe none of whose
 * fixes has held yet in the run gets only a few at a time. Without it, what the whole run takes
 * when no fix is refused — what can be said beforehand.
 *
 * Take candidates in their order until the limits are reached (GRD1): so many new pull
 * requests a run, so many of one recipe, so many open in one repository, and for a campaign its
 * rate. A candidate that only a campaign asks for waits when that campaign's rate is used up;
 * one that `auto` asks for does not need a campaign to have room.
 */
export function choose(
  candidates: readonly Candidate[],
  used: Used,
  remediation: Configuration["remediation"],
  rates: ReadonlyMap<number, number>,
  options: { probe?: boolean } = {},
): Choice {
  const chosen: Chosen[] = [];
  const held = { run: 0, recipe: 0, repository: 0, campaignRate: 0, stopped: 0 };
  let run = used.run;
  const byRecipe = new Map(used.byRecipe);
  const byCampaign = new Map(used.byCampaign);
  const byRepository = new Map(used.byRepository);
  const probed = new Map<string, number>();
  for (const candidate of candidates) {
    if (used.tried.has(`${candidate.repositoryId}\n${candidate.recipeId}`)) continue;
    if (used.stopped.has(candidate.recipeId)) {
      held.stopped++;
      continue;
    }
    if ((byRecipe.get(candidate.recipeId) ?? 0) >= remediation.maxNewPerRecipePerRun) {
      held.recipe++;
      continue;
    }
    if ((byRepository.get(candidate.repositoryId) ?? 0) >= remediation.maxOpenPerRepository) {
      held.repository++;
      continue;
    }
    const campaignId = candidate.campaigns.find((id) => (byCampaign.get(id) ?? 0) < (rates.get(id) ?? 0));
    if (campaignId === undefined && !candidate.auto) {
      held.campaignRate++;
      continue;
    }
    // Asked last, so that it counts what nothing else holds back: what the run would take, were it allowed more.
    if (run >= remediation.maxNewPerRun) {
      held.run++;
      continue;
    }
    // A recipe is tried on a few repositories before it is tried on many (FX5): until one of
    // its fixes held in this run, no more are under way than may be refused before it is stopped.
    // A candidate that waits for that keeps its place: it counts against every limit in this
    // round, so that nothing later in the order is opened instead of it — and what a run opens
    // when no fix is refused is what was said beforehand.
    let waits = false;
    if (options.probe && !used.proven.has(candidate.recipeId)) {
      const sofar = (used.rejected.get(candidate.recipeId) ?? 0) + (probed.get(candidate.recipeId) ?? 0);
      if (sofar >= REJECTIONS_BEFORE_STOPPING) waits = true;
      else probed.set(candidate.recipeId, (probed.get(candidate.recipeId) ?? 0) + 1);
    }
    run++;
    byRecipe.set(candidate.recipeId, (byRecipe.get(candidate.recipeId) ?? 0) + 1);
    byRepository.set(candidate.repositoryId, (byRepository.get(candidate.repositoryId) ?? 0) + 1);
    if (campaignId !== undefined) byCampaign.set(campaignId, (byCampaign.get(campaignId) ?? 0) + 1);
    if (waits) continue;
    chosen.push({
      ...candidate,
      origin: campaignId === undefined ? "auto" : "campaign",
      ...(campaignId === undefined ? {} : { campaignId }),
    });
  }
  return { chosen, held };
}

/** Fixes a run stops asking a recipe for, once this many of its fixes were refused in the run (FX5). */
export const REJECTIONS_BEFORE_STOPPING = 3;

/** What a run has used of the limits so far, read from what it recorded. */
export async function usedBy(db: Querier, runId: number): Promise<Used> {
  // What the run itself asked for. A pull request of an earlier run that this one learns was merged,
  // or has generated again, is this run's to see through — and is not something it opened.
  // A fix that was refused opened nothing: it does not count against what a run may open.
  const mine = await sql<{ repository_id: number; recipe_id: string; campaign_id: number | null; state: string }>`
    select repository_id, recipe_id, campaign_id, state from fix_attempt
    where first_run_id = ${runId} and origin in ('auto', 'campaign')`.execute(db);
  const counts = new Set(["requested", "generating", "verified", "delivering", "open", "merged", "declined", "obsolete", "dry_run"]);
  const used = { run: 0, byRecipe: new Map<string, number>(), byCampaign: new Map<number, number>(), tried: new Set<string>() };
  const rejected = new Map<string, number>();
  const proven = new Set<string>();
  const held = new Set(["verified", "delivering", "open", "merged", "declined", "obsolete", "dry_run"]);
  for (const row of mine.rows) {
    used.tried.add(`${row.repository_id}\n${row.recipe_id}`);
    if (row.state === "rejected") rejected.set(row.recipe_id, (rejected.get(row.recipe_id) ?? 0) + 1);
    if (held.has(row.state)) proven.add(row.recipe_id);
    if (!counts.has(row.state)) continue;
    used.run++;
    used.byRecipe.set(row.recipe_id, (used.byRecipe.get(row.recipe_id) ?? 0) + 1);
    if (row.campaign_id !== null) used.byCampaign.set(Number(row.campaign_id), (used.byCampaign.get(Number(row.campaign_id)) ?? 0) + 1);
  }
  const open = await sql<{ repository_id: number; count: number }>`
    select repository_id, count(*)::int as count from fix_attempt
    where ended_at is null and not preview_only group by 1`.execute(db);
  return {
    ...used,
    byRepository: new Map(open.rows.map((row) => [row.repository_id, row.count])),
    // A recipe one of whose fixes held is not stopped by those that did not: they are its repositories' matter.
    stopped: new Set(
      [...rejected].filter(([recipe, count]) => count >= REJECTIONS_BEFORE_STOPPING && !proven.has(recipe)).map(([recipe]) => recipe),
    ),
    rejected,
    proven,
  };
}

/** The mode in effect of every connection the control repo declares. */
export async function connectionModes(db: Querier): Promise<Map<string, EffectiveMode>> {
  const running = await remediatorRunning(db);
  const connections = await db.selectFrom("connection").selectAll().where("removed_at", "is", null).execute();
  return new Map(connections.map((connection) => [connection.id, effectiveMode(connection, running)]));
}

/** What a recipe and a selector cover: the repositories the recipe is applied to with a fix that is allowed, and those failing it now. */
export async function coverage(
  db: Querier,
  plan: PlanCatalog,
  recipeId: string,
  selector: Selector,
): Promise<{ covered: number; failing: number }> {
  const ids = (await db.selectFrom("repository").select("id").where("in_scope", "=", true).where("deleted_at", "is", null).execute()).map(
    (row) => row.id,
  );
  const covered: number[] = [];
  for (const repository of await loadRepositories(db, ids)) {
    const info = repoInfoFromRow(repository.provider, repository, repository.head_sha);
    const applied = plan.resolve(info).resolution.applied.get(recipeId);
    if (applied && applied.fixMode !== "disabled" && selectorMatches(selector, info)) covered.push(repository.id);
  }
  let failing = 0;
  for (const batch of chunks(covered, 1000)) {
    const row = await db
      .selectFrom("result_state")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .where("recipe_id", "=", recipeId)
      .where("effective_status", "=", "fail")
      .where("repository_id", "in", batch)
      .executeTakeFirstOrThrow();
    failing += Number(row.count);
  }
  return { covered: covered.length, failing };
}
