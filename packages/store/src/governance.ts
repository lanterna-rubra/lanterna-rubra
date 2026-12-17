/**
 * What policies and exemptions leave in the database: the exemption register, the derived
 * columns of results, findings, stored scores, and the daily snapshots.
 *
 * The decisions are made by the caller, from the catalog version; this module reads what they
 * are made from and writes what was decided, in sets.
 */
import type { Exemption } from "@lanterna-rubra/core";
import { sql } from "kysely";

import { chunks, type Db, json, type Querier } from "./db.ts";
import type { GovernedColumns } from "./results.ts";
import type { FindingCloseReason, FindingMetrics, FixFigures, StatusCountsRecord } from "./schema.ts";

// ---------------------------------------------------------------------------------------------
// Exemptions
// ---------------------------------------------------------------------------------------------

export interface ExemptionSync {
  /** Identities that this catalog version brought. */
  begun: string[];
  /** Identities that were there and are not any more. */
  ended: string[];
}

/**
 * Make the exemption register follow a catalog version. An exemption keeps its identity, and
 * the record of where it first appeared, through edits of its reason and date.
 */
export async function syncExemptions(
  db: Db,
  version: { id: number; controlCommit: string | null; exemptions: readonly Exemption[] },
  at: Date,
): Promise<ExemptionSync> {
  return db.transaction().execute(async (tx) => {
    const known = new Map(
      (await tx.selectFrom("exemption").select(["id", "removed_at"]).forUpdate().execute()).map((row) => [row.id, row]),
    );
    const present = new Set(version.exemptions.map((exemption) => exemption.id));
    const begun = version.exemptions.filter((exemption) => known.get(exemption.id)?.removed_at !== null).map((exemption) => exemption.id);
    const ended = [...known.values()].filter((row) => row.removed_at === null && !present.has(row.id)).map((row) => row.id);

    for (const batch of chunks(version.exemptions, 500)) {
      await tx
        .insertInto("exemption")
        .values(
          batch.map((exemption) => ({
            id: exemption.id,
            recipe_id: exemption.recipe,
            repos: json(exemption.repos),
            reason: exemption.reason,
            ticket: exemption.ticket ?? null,
            expires: exemption.expires ?? null,
            permanent: exemption.permanent,
            file: exemption.file ?? null,
            first_catalog_version_id: version.id,
            first_commit: version.controlCommit,
            first_seen_at: at,
            last_catalog_version_id: version.id,
          })),
        )
        .onConflict((conflict) =>
          conflict.column("id").doUpdateSet((eb) => ({
            recipe_id: eb.ref("excluded.recipe_id"),
            repos: eb.ref("excluded.repos"),
            reason: eb.ref("excluded.reason"),
            ticket: eb.ref("excluded.ticket"),
            expires: eb.ref("excluded.expires"),
            permanent: eb.ref("excluded.permanent"),
            file: eb.ref("excluded.file"),
            last_catalog_version_id: eb.ref("excluded.last_catalog_version_id"),
            removed_catalog_version_id: null,
            removed_at: null,
          })),
        )
        .execute();
    }
    for (const batch of chunks(ended, 1000)) {
      await tx.updateTable("exemption").set({ removed_catalog_version_id: version.id, removed_at: at }).where("id", "in", batch).execute();
    }
    return { begun, ended };
  });
}

// ---------------------------------------------------------------------------------------------
// The derived columns of results
// ---------------------------------------------------------------------------------------------

export interface GovernedPair {
  repository_id: number;
  recipe_id: string;
  raw_status: string;
  effective_status: string;
  enforcement: "advisory" | "enforced" | null;
  weight: number | null;
  policy: string | null;
  exemption_id: string | null;
  since: Date;
  head_sha: string | null;
  recipe_digest: string;
}

/** Every stored result of the given repositories, without evidence. */
export async function loadGovernedPairs(db: Querier, repositoryIds: readonly number[]): Promise<Map<number, GovernedPair[]>> {
  const out = new Map<number, GovernedPair[]>();
  for (const batch of chunks(repositoryIds, 500)) {
    const rows = await db
      .selectFrom("result_state")
      .select([
        "repository_id",
        "recipe_id",
        "raw_status",
        "effective_status",
        "enforcement",
        "weight",
        "policy",
        "exemption_id",
        "since",
        "head_sha",
        "recipe_digest",
      ])
      .where("repository_id", "in", batch)
      .execute();
    for (const row of rows) {
      const list = out.get(row.repository_id);
      if (list) list.push(row);
      else out.set(row.repository_id, [row]);
    }
  }
  return out;
}

export interface PairUpdate extends GovernedColumns {
  repositoryId: number;
  recipeId: string;
  /** The effective status before; a transition is written when it differs. */
  from: string;
  /** Why the effective status changed, when it did. */
  cause?: string;
  headSha: string | null;
  recipeDigest: string;
}

export interface PairRetirement {
  repositoryId: number;
  recipeId: string;
  from: string;
  headSha: string | null;
  recipeDigest: string;
}

/** The status a pair has in history once no policy applies its recipe any more. */
export const RETIRED = "retired";

/**
 * Write what the policies and exemptions now make of results that no evaluation touched, and
 * retire the pairs that are no longer applied. Each change of effective status is a transition
 * that says what caused it.
 */
export async function applyGoverned(
  tx: Querier,
  input: { runId: number; at: Date; updates: readonly PairUpdate[]; retired: readonly PairRetirement[] },
): Promise<{ transitions: number }> {
  let transitions = 0;
  for (const batch of chunks(input.updates, 5000)) {
    const rows = batch.map((update) => ({
      r: update.repositoryId,
      i: update.recipeId,
      s: update.effective,
      e: update.enforcement,
      w: update.weight,
      p: update.policy,
      x: update.exemptionId,
    }));
    await sql`
      update result_state as state
      set effective_status = v.s,
          enforcement = v.e,
          weight = v.w,
          policy = v.p,
          exemption_id = v.x,
          since = case when state.effective_status = v.s then state.since else ${input.at} end
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as v(r integer, i text, s text, e text, w double precision, p text, x text)
      where state.repository_id = v.r and state.recipe_id = v.i`.execute(tx);
  }
  const moved = input.updates.filter((update) => update.from !== update.effective);
  for (const batch of chunks(moved, 1000)) {
    await tx
      .insertInto("result_transition")
      .values(
        batch.map((update) => ({
          repository_id: update.repositoryId,
          recipe_id: update.recipeId,
          from_status: update.from,
          to_status: update.effective,
          run_id: input.runId,
          head_sha: update.headSha,
          recipe_digest: update.recipeDigest,
          at: input.at,
          cause: update.cause ?? null,
        })),
      )
      .execute();
    transitions += batch.length;
  }
  for (const batch of chunks(input.retired, 1000)) {
    await sql`
      delete from result_state as state
      using jsonb_to_recordset(${JSON.stringify(batch.map((pair) => ({ r: pair.repositoryId, i: pair.recipeId })))}::jsonb) as v(r integer, i text)
      where state.repository_id = v.r and state.recipe_id = v.i`.execute(tx);
    await tx
      .insertInto("result_transition")
      .values(
        batch.map((pair) => ({
          repository_id: pair.repositoryId,
          recipe_id: pair.recipeId,
          from_status: pair.from,
          to_status: RETIRED,
          run_id: input.runId,
          head_sha: pair.headSha,
          recipe_digest: pair.recipeDigest,
          at: input.at,
          cause: RETIRED,
        })),
      )
      .execute();
    transitions += batch.length;
  }
  return { transitions };
}

// ---------------------------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------------------------

export interface OpenFinding {
  id: number;
  repository_id: number;
  recipe_id: string;
  enforcement: "advisory" | "enforced";
}

export async function loadOpenFindings(db: Querier, repositoryIds: readonly number[]): Promise<Map<string, OpenFinding>> {
  const out = new Map<string, OpenFinding>();
  for (const batch of chunks(repositoryIds, 2000)) {
    const rows = await db
      .selectFrom("finding")
      .select(["id", "repository_id", "recipe_id", "enforcement"])
      .where("closed_at", "is", null)
      .where("repository_id", "in", batch)
      .execute();
    for (const row of rows) out.set(`${row.repository_id}\n${row.recipe_id}`, row);
  }
  return out;
}

export interface FindingChanges {
  runId: number;
  opened: ReadonlyArray<{ repositoryId: number; recipeId: string; enforcement: "advisory" | "enforced"; at: Date }>;
  closed: ReadonlyArray<{ id: number; reason: FindingCloseReason; at: Date }>;
  /** Open findings whose recipe went from advisory to enforced or back. */
  enforcement: ReadonlyArray<{ id: number; enforcement: "advisory" | "enforced" }>;
}

/**
 * Open and close findings. One that opens on a pair whose previous finding was fixed is a
 * regression: the problem came back.
 */
export async function applyFindings(tx: Querier, changes: FindingChanges): Promise<{ regressions: number }> {
  for (const batch of chunks(changes.closed, 5000)) {
    await sql`
      update finding
      set closed_at = greatest(v.at, finding.opened_at), closed_run_id = ${changes.runId}, close_reason = v.reason
      from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) as v(id bigint, reason text, at timestamptz)
      where finding.id = v.id and finding.closed_at is null`.execute(tx);
  }
  for (const batch of chunks(changes.enforcement, 5000)) {
    await sql`
      update finding set enforcement = v.enforcement
      from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) as v(id bigint, enforcement text)
      where finding.id = v.id`.execute(tx);
  }
  let regressions = 0;
  for (const batch of chunks(changes.opened, 5000)) {
    const rows = batch.map((item) => ({ r: item.repositoryId, i: item.recipeId, e: item.enforcement, at: item.at }));
    const inserted = await sql<{ regression: boolean }>`
      insert into finding (repository_id, recipe_id, enforcement, opened_at, opened_run_id, regression)
      select v.r, v.i, v.e, v.at, ${changes.runId},
        coalesce((
          select previous.close_reason = 'fixed' from finding as previous
          where previous.repository_id = v.r and previous.recipe_id = v.i
          order by previous.id desc limit 1
        ), false)
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as v(r integer, i text, e text, at timestamptz)
      on conflict (repository_id, recipe_id) where closed_at is null do nothing
      returning regression`.execute(tx);
    regressions += inserted.rows.filter((row) => row.regression).length;
  }
  return { regressions };
}

// ---------------------------------------------------------------------------------------------
// Scores
// ---------------------------------------------------------------------------------------------

export interface ScoreWrite {
  repositoryId: number;
  score: number | null;
  grade: string | null;
  capped: boolean;
  passedWeight: number;
  failedWeight: number;
  criticalFailures: number;
  enforced: StatusCountsRecord;
  advisory: StatusCountsRecord;
  policies: string[];
  governanceKey: string;
}

/** Store the current score of repositories, and note that nothing about them is waiting to be derived. */
export async function writeScores(tx: Querier, runId: number, at: Date, scores: readonly ScoreWrite[]): Promise<void> {
  for (const batch of chunks(scores, 1000)) {
    await tx
      .insertInto("repository_score")
      .values(
        batch.map((score) => ({
          repository_id: score.repositoryId,
          score: score.score,
          grade: score.grade,
          capped: score.capped,
          passed_weight: score.passedWeight,
          failed_weight: score.failedWeight,
          critical_failures: score.criticalFailures,
          enforced: json(score.enforced),
          advisory: json(score.advisory),
          policies: json(score.policies),
          governance_key: score.governanceKey,
          dirty: false,
          run_id: runId,
          computed_at: at,
        })),
      )
      .onConflict((conflict) =>
        conflict.column("repository_id").doUpdateSet((eb) => ({
          score: eb.ref("excluded.score"),
          grade: eb.ref("excluded.grade"),
          capped: eb.ref("excluded.capped"),
          passed_weight: eb.ref("excluded.passed_weight"),
          failed_weight: eb.ref("excluded.failed_weight"),
          critical_failures: eb.ref("excluded.critical_failures"),
          enforced: eb.ref("excluded.enforced"),
          advisory: eb.ref("excluded.advisory"),
          policies: eb.ref("excluded.policies"),
          governance_key: eb.ref("excluded.governance_key"),
          dirty: false,
          run_id: eb.ref("excluded.run_id"),
          computed_at: eb.ref("excluded.computed_at"),
        })),
      )
      .execute();
  }
}

/**
 * Repositories that left the scope, or the organization: their findings are closed, saying so,
 * and they have no current score. Their results and history stay.
 */
export async function closeOutOfScope(tx: Querier, runId: number, at: Date): Promise<{ findingsClosed: number; scoresRemoved: number }> {
  const closed = await sql`
    update finding set closed_at = greatest(${at}, opened_at), closed_run_id = ${runId}, close_reason = 'out_of_scope'
    from repository
    where repository.id = finding.repository_id and not repository.in_scope and finding.closed_at is null`.execute(tx);
  const removed = await sql`
    delete from repository_score using repository
    where repository.id = repository_score.repository_id and not repository.in_scope`.execute(tx);
  return { findingsClosed: Number(closed.numAffectedRows ?? 0), scoresRemoved: Number(removed.numAffectedRows ?? 0) };
}

// ---------------------------------------------------------------------------------------------
// Annotations
// ---------------------------------------------------------------------------------------------

export interface NewAnnotation {
  /** What makes it the same annotation when it is written again. */
  key: string;
  day: string;
  catalogVersionId?: number;
  kind: string;
  subject: string;
  detail?: Record<string, unknown>;
}

/** Record annotations once: one that is already there is left as it is. Returns those that were new. */
export async function addAnnotations(db: Querier, annotations: readonly NewAnnotation[]): Promise<NewAnnotation[]> {
  const added = new Set<string>();
  for (const batch of chunks(annotations, 1000)) {
    const rows = await db
      .insertInto("annotation")
      .values(
        batch.map((item) => ({
          key: item.key,
          day: item.day,
          catalog_version_id: item.catalogVersionId ?? null,
          kind: item.kind,
          subject: item.subject,
          detail: json(item.detail ?? {}),
        })),
      )
      .onConflict((conflict) => conflict.column("key").doNothing())
      .returning("key")
      .execute();
    for (const row of rows) added.add(row.key);
  }
  return annotations.filter((item) => added.has(item.key));
}

// ---------------------------------------------------------------------------------------------
// Daily snapshots
// ---------------------------------------------------------------------------------------------

export const NO_FIX_FIGURES: FixFigures = { opened: 0, merged: 0, declined: 0, open: 0, mergeSeconds: 0, fixedByPullRequest: 0 };

/** What a snapshot written before fixes existed lacks is filled in from here: nothing had been opened. */
export const NO_METRICS: FindingMetrics & { fixes: FixFigures } = {
  open: 0,
  opened: 0,
  fixed: 0,
  regressions: 0,
  resolveSeconds: 0,
  ages: [0, 0, 0, 0],
  exempt: 0,
  exemptDays: 0,
  fixes: NO_FIX_FIGURES,
};

/** The metrics of a stored snapshot with everything a reader expects, whenever it was written. */
export const fullMetrics = (stored: Partial<FindingMetrics> | null | undefined): FindingMetrics & { fixes: FixFigures } => ({
  ...NO_METRICS,
  ...stored,
  fixes: { ...NO_FIX_FIGURES, ...stored?.fixes },
});

export function addMetrics(into: FindingMetrics, other: Partial<FindingMetrics>): FindingMetrics {
  into.open += other.open ?? 0;
  into.opened += other.opened ?? 0;
  into.fixed += other.fixed ?? 0;
  into.regressions += other.regressions ?? 0;
  into.resolveSeconds += other.resolveSeconds ?? 0;
  into.exempt += other.exempt ?? 0;
  into.exemptDays += other.exemptDays ?? 0;
  (other.ages ?? []).forEach((count, index) => {
    into.ages[index] = (into.ages[index] ?? 0) + count;
  });
  if (other.fixes) {
    const fixes = (into.fixes ??= { ...NO_FIX_FIGURES });
    for (const key of Object.keys(NO_FIX_FIGURES) as Array<keyof FixFigures>) fixes[key] += other.fixes[key] ?? 0;
  }
  return into;
}

/** Without `fixes`: a snapshot says nothing of pull requests where there were none, as before there could be any. */
export const emptyMetrics = (): FindingMetrics => {
  const { fixes: _none, ...rest } = NO_METRICS;
  return { ...rest, ages: [0, 0, 0, 0] };
};

export interface SnapshotInput {
  /** `YYYY-MM-DD`: the day the snapshot belongs to. */
  day: string;
  /** The time zone that day is a day of. */
  timeZone: string;
  at: Date;
  /** Attribute names to roll up by, besides connection, organization and visibility. */
  dimensions: readonly string[];
}

export interface SnapshotResult {
  repositories: number;
  rollups: number;
  recipes: number;
}

type MetricsRow = {
  key: string | number;
  open: number;
  opened: number;
  fixed: number;
  regressions: number;
  resolve_seconds: number;
  a7: number;
  a30: number;
  a90: number;
  older: number;
  by_pull_request: number;
};

/** What happened to enforced findings on the day, and how old the open ones are, grouped by a column of `finding`. */
async function findingMetrics(
  tx: Querier,
  column: "repository_id" | "recipe_id",
  input: SnapshotInput,
): Promise<Map<string | number, FindingMetrics>> {
  const start = sql`(${input.day}::date::timestamp at time zone ${input.timeZone})`;
  const end = sql`((${input.day}::date + 1)::timestamp at time zone ${input.timeZone})`;
  const rows = await sql<MetricsRow>`
    select ${sql.ref(`finding.${column}`)} as key,
      count(*) filter (where closed_at is null)::int as open,
      count(*) filter (where opened_at >= ${start} and opened_at < ${end})::int as opened,
      count(*) filter (where close_reason = 'fixed' and closed_at >= ${start} and closed_at < ${end})::int as fixed,
      count(*) filter (where regression and opened_at >= ${start} and opened_at < ${end})::int as regressions,
      coalesce(sum(extract(epoch from closed_at - opened_at)) filter (where close_reason = 'fixed' and closed_at >= ${start} and closed_at < ${end}), 0)::float8 as resolve_seconds,
      count(*) filter (where closed_at is null and ${input.at} - opened_at <= interval '7 days')::int as a7,
      count(*) filter (where closed_at is null and ${input.at} - opened_at > interval '7 days' and ${input.at} - opened_at <= interval '30 days')::int as a30,
      count(*) filter (where closed_at is null and ${input.at} - opened_at > interval '30 days' and ${input.at} - opened_at <= interval '90 days')::int as a90,
      count(*) filter (where closed_at is null and ${input.at} - opened_at > interval '90 days')::int as older,
      count(*) filter (where close_reason = 'fixed' and fixed_by_attempt_id is not null and closed_at >= ${start} and closed_at < ${end})::int as by_pull_request
    from finding
    where finding.enforcement = 'enforced' and (finding.closed_at is null or finding.closed_at >= ${start})
    group by 1`.execute(tx);
  const exempt = await sql<{ key: string | number; exempt: number; days: number }>`
    select ${sql.ref(`result_state.${column}`)} as key, count(*)::int as exempt,
      coalesce(sum(extract(epoch from ${input.at} - since) / 86400), 0)::float8 as days
    from result_state
    join repository on repository.id = result_state.repository_id and repository.in_scope
    where effective_status = 'exempt'
    group by 1`.execute(tx);
  const out = new Map<string | number, FindingMetrics>();
  for (const row of rows.rows) {
    out.set(row.key, {
      open: row.open,
      opened: row.opened,
      fixed: row.fixed,
      regressions: row.regressions,
      resolveSeconds: Math.round(row.resolve_seconds),
      ages: [row.a7, row.a30, row.a90, row.older],
      exempt: 0,
      exemptDays: 0,
      ...(row.by_pull_request > 0 ? { fixes: { ...NO_FIX_FIGURES, fixedByPullRequest: row.by_pull_request } } : {}),
    });
  }
  for (const row of exempt.rows) {
    const metrics = out.get(row.key) ?? emptyMetrics();
    metrics.exempt = row.exempt;
    metrics.exemptDays = Math.round(row.days * 10) / 10;
    out.set(row.key, metrics);
  }
  // The pull requests of the engine: what was opened, merged and declined on the day, and what is open.
  // A pull request is merged or declined by a person at any hour, and a day's snapshot is written
  // once, by the run of that day: both are counted on the day the engine learned of them — the day
  // the fix ended here — or a merge after the night's run would be on no day at all.
  const fixes = await sql<{ key: string | number; opened: number; merged: number; declined: number; open: number; merge_seconds: number }>`
    select ${sql.ref(`fix_attempt.${column}`)} as key,
      count(*) filter (where opened_at >= ${start} and opened_at < ${end})::int as opened,
      count(*) filter (where state = 'merged' and ended_at >= ${start} and ended_at < ${end})::int as merged,
      count(*) filter (where state = 'declined' and ended_at >= ${start} and ended_at < ${end})::int as declined,
      count(*) filter (where state = 'open')::int as open,
      coalesce(sum(extract(epoch from merged_at - opened_at)) filter (where state = 'merged' and ended_at >= ${start} and ended_at < ${end}), 0)::float8 as merge_seconds
    from fix_attempt
    where opened_at is not null and (ended_at is null or ended_at >= ${start})
    group by 1`.execute(tx);
  for (const row of fixes.rows) {
    if (row.opened + row.merged + row.declined + row.open === 0) continue;
    const metrics = out.get(row.key) ?? emptyMetrics();
    metrics.fixes = {
      opened: row.opened,
      merged: row.merged,
      declined: row.declined,
      open: row.open,
      mergeSeconds: Math.round(row.merge_seconds),
      fixedByPullRequest: metrics.fixes?.fixedByPullRequest ?? 0,
    };
    out.set(row.key, metrics);
  }
  return out;
}

/** What a roll-up needs to know of a repository. */
export interface RollupSource {
  id: number;
  connection_id: string;
  organization: string;
  visibility: string;
  topics: string[];
  languages: string[];
  attributes: Record<string, unknown>;
  score: number | null;
  grade: string | null;
}

export interface RollupGroup {
  dimension: string;
  value: string;
  score: number | null;
  repositories: number;
  unscored: number;
  grades: Record<string, number>;
  metrics: FindingMetrics;
}

/**
 * The roll-ups of a set of scored repositories: all of them, by connection, organization and
 * visibility, and by each configured dimension. A repository counts under each value it has: a
 * list-valued attribute puts it in several groups.
 */
export function rollUp(
  rows: readonly RollupSource[],
  dimensions: readonly string[],
  metricsOf: (repositoryId: number) => FindingMetrics | undefined,
): RollupGroup[] {
  interface Group {
    sum: number;
    scored: number;
    repositories: number;
    grades: Record<string, number>;
    metrics: FindingMetrics;
  }
  const groups = new Map<string, Group>();
  const count = (dimension: string, value: string, row: RollupSource) => {
    const key = `${dimension}\n${value}`;
    let group = groups.get(key);
    if (!group) {
      group = { sum: 0, scored: 0, repositories: 0, grades: {}, metrics: emptyMetrics() };
      groups.set(key, group);
    }
    group.repositories++;
    if (row.score !== null) {
      group.sum += row.score;
      group.scored++;
    }
    if (row.grade !== null) group.grades[row.grade] = (group.grades[row.grade] ?? 0) + 1;
    addMetrics(group.metrics, metricsOf(row.id) ?? emptyMetrics());
  };
  for (const row of rows) {
    count("all", "all", row);
    count("connection", row.connection_id, row);
    count("organization", row.organization, row);
    count("visibility", row.visibility, row);
    for (const dimension of dimensions) {
      const raw = dimension === "topics" ? row.topics : dimension === "languages" ? row.languages : row.attributes[dimension];
      if (raw === undefined || raw === null) continue;
      for (const value of new Set((Array.isArray(raw) ? raw : [raw]).map(String))) count(dimension, value, row);
    }
  }
  return [...groups.entries()].map(([key, group]) => {
    const [dimension, value] = key.split("\n") as [string, string];
    return {
      dimension,
      value,
      score: group.scored > 0 ? group.sum / group.scored : null,
      repositories: group.repositories,
      unscored: group.repositories - group.scored,
      grades: group.grades,
      metrics: group.metrics,
    };
  });
}

/**
 * What had happened to enforced findings by the end of a day that is over, by recipe: the same
 * figures `findingMetrics` gives for today, read back from when each finding opened and closed.
 */
export async function findingMetricsAsOf(tx: Querier, day: string, timeZone: string): Promise<Map<string, FindingMetrics>> {
  const start = sql`(${day}::date::timestamp at time zone ${timeZone})`;
  const end = sql`((${day}::date + 1)::timestamp at time zone ${timeZone})`;
  const open = sql`opened_at < ${end} and (closed_at is null or closed_at >= ${end})`;
  const rows = await sql<MetricsRow>`
    select finding.recipe_id as key,
      count(*) filter (where ${open})::int as open,
      count(*) filter (where opened_at >= ${start} and opened_at < ${end})::int as opened,
      count(*) filter (where close_reason = 'fixed' and closed_at >= ${start} and closed_at < ${end})::int as fixed,
      count(*) filter (where regression and opened_at >= ${start} and opened_at < ${end})::int as regressions,
      coalesce(sum(extract(epoch from closed_at - opened_at)) filter (where close_reason = 'fixed' and closed_at >= ${start} and closed_at < ${end}), 0)::float8 as resolve_seconds,
      count(*) filter (where ${open} and ${end} - opened_at <= interval '7 days')::int as a7,
      count(*) filter (where ${open} and ${end} - opened_at > interval '7 days' and ${end} - opened_at <= interval '30 days')::int as a30,
      count(*) filter (where ${open} and ${end} - opened_at > interval '30 days' and ${end} - opened_at <= interval '90 days')::int as a90,
      count(*) filter (where ${open} and ${end} - opened_at > interval '90 days')::int as older
    from finding
    where finding.enforcement = 'enforced' and finding.opened_at < ${end} and (finding.closed_at is null or finding.closed_at >= ${start})
    group by 1`.execute(tx);
  return new Map(
    rows.rows.map((row) => [
      String(row.key),
      {
        open: row.open,
        opened: row.opened,
        fixed: row.fixed,
        regressions: row.regressions,
        resolveSeconds: Math.round(row.resolve_seconds),
        ages: [row.a7, row.a30, row.a90, row.older],
        exempt: 0,
        exemptDays: 0,
      },
    ]),
  );
}

const countsOf = (): StatusCountsRecord => ({ pass: 0, fail: 0, not_applicable: 0, blocked: 0, exempt: 0, error: 0 });

/**
 * Write the day's snapshot: the score of every repository, every roll-up, and every recipe's
 * compliance. A snapshot already written for the day is replaced, in one transaction.
 */
export async function writeSnapshots(db: Db, input: SnapshotInput): Promise<SnapshotResult> {
  return db.transaction().execute(async (tx) => {
    const byRepository = await findingMetrics(tx, "repository_id", input);
    const repositories = await tx
      .selectFrom("repository_score")
      .innerJoin("repository", "repository.id", "repository_score.repository_id")
      .innerJoin("connection", "connection.id", "repository.connection_id")
      .select([
        "repository.id",
        "repository.connection_id",
        "connection.organization",
        "repository.visibility",
        "repository.topics",
        "repository.languages",
        "repository.attributes",
        "repository_score.score",
        "repository_score.grade",
        "repository_score.passed_weight",
        "repository_score.failed_weight",
        "repository_score.enforced",
        "repository_score.advisory",
      ])
      .where("repository.in_scope", "=", true)
      .execute();

    await tx.deleteFrom("repo_score_daily").where("day", "=", input.day).execute();
    for (const batch of chunks(repositories, 1000)) {
      await tx
        .insertInto("repo_score_daily")
        .values(
          batch.map((row) => ({
            day: input.day,
            repository_id: row.id,
            score: row.score,
            grade: row.grade,
            passed_weight: row.passed_weight,
            failed_weight: row.failed_weight,
            failing: row.enforced.fail ?? 0,
            advisory_failing: row.advisory.fail ?? 0,
            metrics: json(byRepository.get(row.id) ?? emptyMetrics()),
          })),
        )
        .execute();
    }

    // Roll-ups.
    const groups = rollUp(repositories, input.dimensions, (id) => byRepository.get(id));
    await tx.deleteFrom("rollup_daily").where("day", "=", input.day).execute();
    for (const batch of chunks(groups, 1000)) {
      await tx
        .insertInto("rollup_daily")
        .values(batch.map((group) => ({ day: input.day, ...group, grades: json(group.grades), metrics: json(group.metrics) })))
        .execute();
    }

    // Recipes: the counts of every status where the recipe is applied, enforced and advisory apart.
    const byRecipe = await findingMetrics(tx, "recipe_id", input);
    const counts = await sql<{ recipe_id: string; enforcement: "advisory" | "enforced"; status: keyof StatusCountsRecord; count: number }>`
      select result_state.recipe_id, result_state.enforcement, result_state.effective_status as status, count(*)::int as count
      from result_state
      join repository on repository.id = result_state.repository_id and repository.in_scope
      where result_state.enforcement is not null
      group by 1, 2, 3`.execute(tx);
    const recipes = new Map<string, { enforced: StatusCountsRecord; advisory: StatusCountsRecord }>();
    for (const row of counts.rows) {
      let entry = recipes.get(row.recipe_id);
      if (!entry) {
        entry = { enforced: countsOf(), advisory: countsOf() };
        recipes.set(row.recipe_id, entry);
      }
      if (row.status in entry[row.enforcement]) entry[row.enforcement][row.status] += row.count;
    }
    await tx.deleteFrom("recipe_daily").where("day", "=", input.day).execute();
    for (const batch of chunks([...recipes.entries()], 1000)) {
      await tx
        .insertInto("recipe_daily")
        .values(
          batch.map(([recipeId, entry]) => {
            const passing = entry.enforced.pass + entry.advisory.pass;
            const failing = entry.enforced.fail + entry.advisory.fail;
            return {
              day: input.day,
              recipe_id: recipeId,
              enforced: json(entry.enforced),
              advisory: json(entry.advisory),
              compliance: passing + failing > 0 ? passing / (passing + failing) : null,
              metrics: json(byRecipe.get(recipeId) ?? emptyMetrics()),
            };
          }),
        )
        .execute();
    }
    return { repositories: repositories.length, rollups: groups.length, recipes: recipes.size };
  });
}

/** The latest day that has a snapshot, on or before the given one. */
export async function latestSnapshotDay(db: Querier, onOrBefore?: string): Promise<string | undefined> {
  let query = db
    .selectFrom("rollup_daily")
    .select((eb) => eb.fn.max("day").as("day"))
    .where("dimension", "=", "all");
  if (onOrBefore !== undefined) query = query.where("day", "<=", onOrBefore);
  return (await query.executeTakeFirst())?.day ?? undefined;
}

export interface Mover {
  repositoryId: number;
  fullName: string;
  from: number;
  to: number;
  delta: number;
}

/** The repositories whose score rose most and fell most between two days that have snapshots. */
export async function movers(db: Querier, fromDay: string, toDay: string, limit = 10): Promise<{ risers: Mover[]; fallers: Mover[] }> {
  const side = async (direction: "asc" | "desc"): Promise<Mover[]> => {
    const rows = await sql<{ repository_id: number; full_name: string; from: number; to: number; delta: number }>`
      select later.repository_id, repository.full_name, earlier.score as "from", later.score as "to", later.score - earlier.score as delta
      from repo_score_daily as later
      join repo_score_daily as earlier on earlier.repository_id = later.repository_id and earlier.day = ${fromDay}
      join repository on repository.id = later.repository_id
      where later.day = ${toDay} and later.score is not null and earlier.score is not null and later.score <> earlier.score
        and ${direction === "desc" ? sql`later.score > earlier.score` : sql`later.score < earlier.score`}
      order by delta ${sql.raw(direction)}, repository.full_name
      limit ${limit}`.execute(db);
    return rows.rows.map((row) => ({
      repositoryId: row.repository_id,
      fullName: row.full_name,
      from: row.from,
      to: row.to,
      delta: row.delta,
    }));
  };
  return { risers: await side("desc"), fallers: await side("asc") };
}
