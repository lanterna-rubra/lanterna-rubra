/**
 * The history of an installation that ran before policies, scores and findings existed (M2
 * FND4, SNP3, UPG2).
 *
 * M1 recorded every change of every result in `result_transition`. That log is enough to say,
 * for any day since the installation began, what the status of every pair was — and so what
 * the score of every repository was, which findings were open, and when each was fixed. This
 * derives all of it once, after the migration:
 *
 * - a `finding` for every stretch of time a pair failed;
 * - a daily snapshot — repositories, roll-ups, recipes — for every day before the first run
 *   that writes snapshots itself.
 *
 * Results from before policies are treated as policies treat a control repo that has none
 * (S10): every recipe enforced, weighted by its severity.
 *
 * What the log does not hold is filled in with what is true today, and that is the limit of
 * this history: a repository's attributes, a recipe's severity and the scoring rules are
 * today's; and a repository that left the scope without being deleted is counted until the
 * upgrade.
 *
 * The work is cut into pieces that are each stored together with a note of where the work
 * stands, so that it can be stopped at any moment and taken up again, and never does a piece
 * twice.
 */
import { DEFAULT_SCORING, type ScoredResult, scoreRepository, type ScoringRules, type Severity, type Status } from "@lanterna-rubra/core";
import { configurationDocument } from "@lanterna-rubra/declarative";
import {
  chunks,
  type Db,
  emptyMetrics,
  type FindingCloseReason,
  type FindingMetrics,
  findingMetricsAsOf,
  json,
  rollUp,
  type RollupSource,
  type StatusCountsRecord,
} from "@lanterna-rubra/store";
import { sql } from "kysely";

import type { Logger } from "../log.ts";

export const HISTORY_BACKFILL = "m1-history";

type Phase = "repositories" | "rollups" | "recipes";

interface State {
  /** History before this moment is derived; from it on, runs wrote their own. */
  cutoff: string;
  /** Whether no run had derived findings yet: then the failures still open are opened here too. */
  includeOpen: boolean;
  timeZone: string;
  firstDay: string;
  lastDay: string;
  phase: Phase;
  /** The last piece that is stored: a repository id, or a day. */
  after: number | string | null;
  repositories: number;
  findings: number;
  repositoryDays: number;
}

export interface BackfillOptions {
  log: Logger;
  now?: () => Date;
  /** Repositories per piece of work. */
  batch?: number;
  /** Called after every piece that was stored; throwing stops the work there. For tests of resuming. */
  checkpoint?: (state: { phase: Phase; after: number | string | null }) => void;
}

export interface BackfillResult {
  /** `done`: derived now. `already`: derived before. `nothing`: there was no history to derive. */
  outcome: "done" | "already" | "nothing";
  repositories: number;
  findings: number;
  days: number;
  repositoryDays: number;
  firstDay?: string;
  lastDay?: string;
}

const nextDay = (day: string, by = 1) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
function daysFrom(first: string, last: string): string[] {
  const days: string[] = [];
  for (let day = first; day <= last; day = nextDay(day)) days.push(day);
  return days;
}

/** How a failing stretch ends, by the status that ended it. `error` and `blocked` end nothing: nothing is known to have been fixed. */
const CLOSES: Record<string, FindingCloseReason> = {
  pass: "fixed",
  not_applicable: "not_applicable",
  exempt: "exempted",
  retired: "not_applied",
};
const COUNTED = new Set<string>(["pass", "fail", "not_applicable", "blocked", "exempt", "error"]);
const AGE_LIMITS = [7, 30, 90].map((days) => days * 86_400_000);

interface Period {
  recipeId: string;
  openedAt: Date;
  openedRunId: number;
  regression: boolean;
  closedAt?: Date;
  closedRunId?: number;
  reason?: FindingCloseReason;
}

/** The advisory lock one deriving process holds, so that two started together do not both derive. */
const LOCK = 5_207_061;

/**
 * Derive the history of an M1 installation. Safe to call at every start of the `migrate` role:
 * it does its work once, and takes it up where it was left if it was interrupted. Processes
 * that are started together do it one after the other, and all but the first find it done.
 */
export async function backfillHistory(db: Db, options: BackfillOptions): Promise<BackfillResult> {
  // The lock belongs to a connection: this one is held for as long as the work takes, and
  // PostgreSQL lets go of the lock by itself if the process dies.
  return db.connection().execute(async (holder) => {
    await sql`select pg_advisory_lock(${LOCK})`.execute(holder);
    try {
      return await deriveHistory(db, options);
    } finally {
      await sql`select pg_advisory_unlock(${LOCK})`.execute(holder);
    }
  });
}

async function deriveHistory(db: Db, options: BackfillOptions): Promise<BackfillResult> {
  const { log } = options;
  const now = options.now ?? (() => new Date());
  const batchSize = options.batch ?? 200;

  const existing = await db.selectFrom("backfill").selectAll().where("name", "=", HISTORY_BACKFILL).executeTakeFirst();
  const summary = (outcome: BackfillResult["outcome"], state?: State): BackfillResult => ({
    outcome,
    repositories: state?.repositories ?? 0,
    findings: state?.findings ?? 0,
    repositoryDays: state?.repositoryDays ?? 0,
    days: state ? daysFrom(state.firstDay, state.lastDay).length : 0,
    ...(state ? { firstDay: state.firstDay, lastDay: state.lastDay } : {}),
  });
  if (existing?.finished_at) return summary("already", "cutoff" in existing.state ? (existing.state as unknown as State) : undefined);

  // Today's rules, time zone and dimensions: the newest catalog version on record has them.
  const version = await db
    .selectFrom("catalog_version")
    .select("config")
    .where("preview", "=", false)
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  const config = version ? configurationDocument.safeParse(version.config) : undefined;
  const timeZone = config?.success ? config.data.schedule.timezone : "UTC";
  const scoring: ScoringRules = config?.success ? config.data.scoring : DEFAULT_SCORING;
  const dimensions = config?.success ? config.data.rollups.dimensions : [];

  let state: State;
  if (existing && "cutoff" in existing.state) {
    state = existing.state as unknown as State;
    log.info("history back-fill: taken up where it stopped", { phase: state.phase, after: state.after });
  } else {
    // The first run that derived statuses itself is where this history ends.
    const first = await sql<{ at: Date | null }>`select min(started_at) as at from run where stages ? 'resolve'`.execute(db);
    const firstDerived = first.rows[0]?.at ?? null;
    const cutoff = firstDerived ?? now();
    const bounds = await sql<{ first: string | null; last: string }>`
      select to_char(min(at) at time zone ${timeZone}, 'YYYY-MM-DD') as first,
        to_char((${cutoff}::timestamptz at time zone ${timeZone})::date - 1, 'YYYY-MM-DD') as last
      from result_transition where at < ${cutoff}`.execute(db);
    const firstDay = bounds.rows[0]?.first ?? null;
    if (firstDay === null) {
      await db
        .insertInto("backfill")
        .values({ name: HISTORY_BACKFILL, state: json({}), finished_at: now() })
        .onConflict((conflict) => conflict.column("name").doUpdateSet({ finished_at: now() }))
        .execute();
      log.info("history back-fill: there is no history from before to derive");
      return summary("nothing");
    }
    state = {
      cutoff: cutoff.toISOString(),
      includeOpen: firstDerived === null,
      timeZone,
      firstDay,
      lastDay: (bounds.rows[0] as { last: string }).last,
      phase: "repositories",
      after: null,
      repositories: 0,
      findings: 0,
      repositoryDays: 0,
    };
    await db
      .insertInto("backfill")
      .values({ name: HISTORY_BACKFILL, state: json(state) })
      .onConflict((conflict) => conflict.column("name").doUpdateSet({ state: json(state) }))
      .execute();
    log.info("history back-fill: started", { from: state.firstDay, to: state.lastDay, timeZone: state.timeZone });
  }

  const cutoff = new Date(state.cutoff);
  const days = daysFrom(state.firstDay, state.lastDay);
  const save = async (tx: Pick<Db, "updateTable">, change: Partial<State>) => {
    state = { ...state, ...change };
    await tx
      .updateTable("backfill")
      .set({ state: json(state) })
      .where("name", "=", HISTORY_BACKFILL)
      .execute();
  };
  let reported = 0;
  const progress = (fields: Record<string, unknown>, force = false) => {
    if (!force && Date.now() - reported < 5000) return;
    reported = Date.now();
    log.info("history back-fill", { phase: state.phase, ...fields });
  };

  // The end of each day, as a moment: how old an open finding was is measured to it.
  const ends = new Map<string, number>();
  if (days.length > 0) {
    const rows = await sql<{ day: string; ends: Date }>`
      select to_char(d, 'YYYY-MM-DD') as day, ((d::date + 1)::timestamp at time zone ${state.timeZone}) as ends
      from generate_series(${state.firstDay}::date, ${state.lastDay}::date, interval '1 day') as d`.execute(db);
    for (const row of rows.rows) ends.set(row.day, row.ends.getTime());
  }

  // ---------------------------------------------------------------------------------------------
  // Repositories: findings, and the score of every day.
  // ---------------------------------------------------------------------------------------------
  if (state.phase === "repositories") {
    const severities = new Map(
      (await db.selectFrom("recipe").select(["id", "severity"]).execute()).map((row) => [row.id, row.severity as Severity]),
    );
    const total = Number(
      (await sql<{ n: string }>`select count(distinct repository_id) as n from result_transition where at < ${cutoff}`.execute(db)).rows[0]
        ?.n ?? 0,
    );
    for (;;) {
      const repositories = await sql<{ id: number; deleted: string | null; deleted_at: Date | null }>`
        select repository.id, repository.deleted_at, to_char(repository.deleted_at at time zone ${state.timeZone}, 'YYYY-MM-DD') as deleted
        from repository
        where repository.id > ${typeof state.after === "number" ? state.after : 0}
        order by repository.id limit ${batchSize}`.execute(db);
      if (repositories.rows.length === 0) break;
      const ids = repositories.rows.map((row) => row.id);
      const transitions = await sql<{ repository_id: number; recipe_id: string; to_status: string; at: Date; run_id: number; day: string }>`
        select repository_id, recipe_id, to_status, at, run_id, to_char(at at time zone ${state.timeZone}, 'YYYY-MM-DD') as day
        from result_transition
        where repository_id = any(${ids}::int[]) and at < ${cutoff}
        order by repository_id, at, id`.execute(db);
      const byRepository = new Map<number, typeof transitions.rows>();
      for (const row of transitions.rows) {
        const list = byRepository.get(row.repository_id);
        if (list) list.push(row);
        else byRepository.set(row.repository_id, [row]);
      }

      const findings: Array<{ repository_id: number } & Period> = [];
      const daily: Array<Record<string, unknown>> = [];
      let withHistory = 0;
      for (const repository of repositories.rows) {
        const rows = byRepository.get(repository.id);
        if (!rows || rows.length === 0) continue;
        withHistory++;
        const statuses = new Map<string, string>();
        const open = new Map<string, Period>();
        const lastReason = new Map<string, FindingCloseReason>();
        const periods: Period[] = [];
        let today = emptyMetrics();
        const apply = (row: (typeof rows)[number]) => {
          statuses.set(row.recipe_id, row.to_status);
          const period = open.get(row.recipe_id);
          if (period) {
            const reason = CLOSES[row.to_status];
            if (reason === undefined) return;
            period.closedAt = row.at;
            period.closedRunId = row.run_id;
            period.reason = reason;
            open.delete(row.recipe_id);
            lastReason.set(row.recipe_id, reason);
            if (reason === "fixed") {
              today.fixed++;
              today.resolveSeconds += (row.at.getTime() - period.openedAt.getTime()) / 1000;
            }
          } else if (row.to_status === "fail") {
            const opened: Period = {
              recipeId: row.recipe_id,
              openedAt: row.at,
              openedRunId: row.run_id,
              regression: lastReason.get(row.recipe_id) === "fixed",
            };
            open.set(row.recipe_id, opened);
            periods.push(opened);
            today.opened++;
            if (opened.regression) today.regressions++;
          }
        };

        let next = 0;
        let score: ReturnType<typeof scoreRepository> | undefined;
        const first = (rows[0] as { day: string }).day;
        // A repository that was deleted has no days from the day it went.
        const last = repository.deleted !== null && repository.deleted <= state.lastDay ? nextDay(repository.deleted, -1) : state.lastDay;
        for (let day = first; day <= last; day = nextDay(day)) {
          today = emptyMetrics();
          let changed = score === undefined;
          while (next < rows.length && (rows[next] as { day: string }).day <= day) {
            apply(rows[next] as (typeof rows)[number]);
            next++;
            changed = true;
          }
          if (changed) {
            const scored: ScoredResult[] = [];
            for (const [recipeId, status] of statuses) {
              if (!COUNTED.has(status)) continue;
              scored.push({ status: status as Status, enforcement: "enforced", severity: severities.get(recipeId) ?? "medium" });
            }
            score = scoreRepository(scored, scoring);
          }
          const end = ends.get(day) as number;
          const metrics: FindingMetrics = {
            ...today,
            resolveSeconds: Math.round(today.resolveSeconds),
            open: open.size,
            ages: [0, 0, 0, 0],
          };
          for (const period of open.values()) {
            const age = end - period.openedAt.getTime();
            const bucket = AGE_LIMITS.findIndex((limit) => age <= limit);
            const index = (bucket < 0 ? 3 : bucket) as 0 | 1 | 2 | 3;
            metrics.ages[index] += 1;
          }
          const current = score as ReturnType<typeof scoreRepository>;
          daily.push({
            day,
            repository_id: repository.id,
            score: current.score,
            grade: current.grade,
            passed_weight: current.passedWeight,
            failed_weight: current.failedWeight,
            failing: current.enforced.fail,
            advisory_failing: 0,
            metrics: json(metrics),
          });
        }
        // What happened after the last whole day and before the history ends still closes and opens findings.
        while (next < rows.length) apply(rows[next++] as (typeof rows)[number]);
        // A repository that is gone took its open findings with it, when it went.
        if (repository.deleted_at !== null && repository.deleted_at.getTime() < cutoff.getTime()) {
          for (const period of open.values()) {
            period.closedAt = new Date(Math.max(repository.deleted_at.getTime(), period.openedAt.getTime()));
            period.reason = "out_of_scope";
          }
        }
        for (const period of periods) {
          if (period.closedAt !== undefined || state.includeOpen) findings.push({ repository_id: repository.id, ...period });
        }
      }

      const lastId = ids.at(-1) as number;
      await db.transaction().execute(async (tx) => {
        for (const batch of chunks(findings, 2000)) {
          const rows = batch.map((period) => ({
            r: period.repository_id,
            i: period.recipeId,
            g: period.regression,
            o: period.openedAt,
            orun: period.openedRunId,
            c: period.closedAt ?? null,
            crun: period.closedRunId ?? null,
            reason: period.reason ?? null,
          }));
          await sql`
            insert into finding (repository_id, recipe_id, enforcement, regression, opened_at, opened_run_id, closed_at, closed_run_id, close_reason)
            select v.r, v.i, 'enforced', v.g, v.o, v.orun, v.c, v.crun, v.reason
            from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
              as v(r integer, i text, g boolean, o timestamptz, orun integer, c timestamptz, crun integer, reason text)
            on conflict (repository_id, recipe_id) where closed_at is null do nothing`.execute(tx);
        }
        for (const batch of chunks(daily, 2000)) {
          await sql`
            insert into repo_score_daily (day, repository_id, score, grade, passed_weight, failed_weight, failing, advisory_failing, metrics)
            select v.day, v.repository_id, v.score, v.grade, v.passed_weight, v.failed_weight, v.failing, v.advisory_failing, v.metrics::jsonb
            from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
              as v(day date, repository_id integer, score double precision, grade text, passed_weight double precision,
                   failed_weight double precision, failing integer, advisory_failing integer, metrics text)
            on conflict (repository_id, day) do nothing`.execute(tx);
        }
        await save(tx, {
          after: lastId,
          repositories: state.repositories + withHistory,
          findings: state.findings + findings.length,
          repositoryDays: state.repositoryDays + daily.length,
        });
      });
      progress({ repositories: state.repositories, of: total, findings: state.findings });
      options.checkpoint?.({ phase: state.phase, after: state.after });
    }
    await save(db, { phase: "rollups", after: null });
    progress({ repositories: state.repositories, findings: state.findings, repositoryDays: state.repositoryDays }, true);
    options.checkpoint?.({ phase: state.phase, after: state.after });
  }

  // ---------------------------------------------------------------------------------------------
  // Roll-ups: from the daily scores just written, grouped as today's repositories are.
  // ---------------------------------------------------------------------------------------------
  if (state.phase === "rollups") {
    const sources = new Map<number, Omit<RollupSource, "score" | "grade">>();
    const rows = await db
      .selectFrom("repository")
      .innerJoin("connection", "connection.id", "repository.connection_id")
      .select([
        "repository.id",
        "repository.connection_id",
        "connection.organization",
        "repository.visibility",
        "repository.topics",
        "repository.languages",
        "repository.attributes",
      ])
      .execute();
    for (const row of rows) sources.set(row.id, row);
    for (const day of days) {
      if (typeof state.after === "string" && day <= state.after) continue;
      const scores = await db
        .selectFrom("repo_score_daily")
        .select(["repository_id", "score", "grade", "metrics"])
        .where("day", "=", day)
        .execute();
      const metrics = new Map(scores.map((row) => [row.repository_id, row.metrics]));
      const groups = rollUp(
        scores.flatMap((row) => {
          const source = sources.get(row.repository_id);
          return source ? [{ ...source, score: row.score, grade: row.grade }] : [];
        }),
        dimensions,
        (id) => metrics.get(id),
      );
      await db.transaction().execute(async (tx) => {
        await tx.deleteFrom("rollup_daily").where("day", "=", day).execute();
        for (const batch of chunks(groups, 1000)) {
          await tx
            .insertInto("rollup_daily")
            .values(batch.map((group) => ({ day, ...group, grades: json(group.grades), metrics: json(group.metrics) })))
            .execute();
        }
        await save(tx, { after: day });
      });
      progress({ day, of: state.lastDay });
      options.checkpoint?.({ phase: state.phase, after: state.after });
    }
    await save(db, { phase: "recipes", after: null });
    options.checkpoint?.({ phase: state.phase, after: state.after });
  }

  // ---------------------------------------------------------------------------------------------
  // Recipes: how many repositories had each status at the end of each day.
  // ---------------------------------------------------------------------------------------------
  if (state.phase === "recipes") {
    // Every change moves one pair from one status to another on its day; a repository that was
    // deleted takes its pairs with it. Added up day after day, that is the count of each status.
    const deltas = await sql<{ recipe_id: string; day: string; status: string; delta: number }>`
      select recipe_id, day, status, sum(delta)::int as delta from (
        select recipe_id, to_char(at at time zone ${state.timeZone}, 'YYYY-MM-DD') as day, to_status as status, 1 as delta
          from result_transition where at < ${cutoff}
        union all
        select recipe_id, to_char(at at time zone ${state.timeZone}, 'YYYY-MM-DD'), from_status, -1
          from result_transition where at < ${cutoff} and from_status is not null
        union all
        select result_state.recipe_id, to_char(repository.deleted_at at time zone ${state.timeZone}, 'YYYY-MM-DD'), result_state.effective_status, -1
          from result_state join repository on repository.id = result_state.repository_id
          where repository.deleted_at < ${cutoff}
      ) as change
      group by 1, 2, 3
      order by 2`.execute(db);
    const counts = new Map<string, Record<string, number>>();
    let next = 0;
    for (const day of days) {
      while (next < deltas.rows.length && (deltas.rows[next] as { day: string }).day <= day) {
        const row = deltas.rows[next++] as (typeof deltas.rows)[number];
        let entry = counts.get(row.recipe_id);
        if (!entry) {
          entry = {};
          counts.set(row.recipe_id, entry);
        }
        entry[row.status] = (entry[row.status] ?? 0) + row.delta;
      }
      if (typeof state.after === "string" && day <= state.after) continue;
      const metrics = await findingMetricsAsOf(db, day, state.timeZone);
      const values: Array<Record<string, unknown>> = [];
      for (const [recipeId, entry] of counts) {
        const enforced: StatusCountsRecord = { pass: 0, fail: 0, not_applicable: 0, blocked: 0, exempt: 0, error: 0 };
        let any = 0;
        for (const status of Object.keys(enforced) as Array<keyof StatusCountsRecord>) {
          enforced[status] = Math.max(0, entry[status] ?? 0);
          any += enforced[status];
        }
        if (any === 0) continue;
        values.push({
          day,
          recipe_id: recipeId,
          enforced: json(enforced),
          advisory: json({ pass: 0, fail: 0, not_applicable: 0, blocked: 0, exempt: 0, error: 0 }),
          compliance: enforced.pass + enforced.fail > 0 ? enforced.pass / (enforced.pass + enforced.fail) : null,
          metrics: json(metrics.get(recipeId) ?? emptyMetrics()),
        });
      }
      await db.transaction().execute(async (tx) => {
        await tx.deleteFrom("recipe_daily").where("day", "=", day).execute();
        for (const batch of chunks(values, 1000))
          await tx
            .insertInto("recipe_daily")
            .values(batch as never)
            .execute();
        await save(tx, { after: day });
      });
      progress({ day, of: state.lastDay });
      options.checkpoint?.({ phase: state.phase, after: state.after });
    }
  }

  await db.updateTable("backfill").set({ finished_at: now() }).where("name", "=", HISTORY_BACKFILL).execute();
  const result = summary("done", state);
  log.info("history back-fill: done", { ...result });
  return result;
}
