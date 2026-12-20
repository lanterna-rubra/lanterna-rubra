/**
 * What is a fact of the installation and not of one process: the queue, the run in progress,
 * the budgets, the fixes. It is in the database, and is read from there when the page is asked
 * for — by the scheduler that leads and by no other process, so that there is one series of
 * each and not one for every replica; and at most once in ten seconds, whoever asks how often.
 */
import { type Db, effectiveMode, FIX_STATES, fixesWanted, jobCounts, jobsWanted, remediatorRunning } from "@lanterna-rubra/store";
import { sql } from "kysely";

import { remediationStanding } from "./api/routes-fixes.ts";
import { suspensions } from "./remediation/breaker.ts";
import { STAGES } from "./run/pipeline.ts";
import type { Telemetry } from "./telemetry/index.ts";

/** How long a reading stands. */
const FRESH_MS = 10_000;
/** A worker that has not reported for this long is not counted: the figure `/status` goes by. */
const WORKER_ALIVE_MS = 120_000;

export function collectInstallation(telemetry: Telemetry, db: Db, leads: () => boolean, freshMs = FRESH_MS): void {
  const { metrics: m } = telemetry;
  const gauges = [
    m.runStageInProgress,
    m.lastRunFinished,
    m.lastRunRepositories,
    m.jobs,
    m.oldestQueued,
    m.workers,
    m.workerSlots,
    m.workerActive,
    m.workerSlotsWanted,
    m.providerBudgetRemaining,
    m.providerBudgetLimit,
    m.providerBudgetReset,
    m.fixes,
    m.remediationPaused,
    m.remediationDryRun,
    m.connectionWritable,
    m.recipeAutoSuspended,
  ];
  let readAt = 0;
  let led = false;

  telemetry.registry.onCollect(async () => {
    if (!leads()) {
      // Another scheduler serves these now. Keeping the last reading here would be a second
      // series that says something else.
      if (led) for (const gauge of gauges) gauge.clear();
      led = false;
      readAt = 0;
      return;
    }
    if (led && Date.now() - readAt < freshMs) return;
    await read();
    led = true;
    readAt = Date.now();
  });

  async function read(): Promise<void> {
    const running = await db
      .selectFrom("run")
      .select(["id", "stage"])
      .where("status", "=", "running")
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();
    const counts = running ? await jobCounts(db, running.id) : { queued: 0, active: 0, done: 0, dead: 0 };
    const oldest = running
      ? await sql<{ seconds: number | null }>`
          select extract(epoch from now() - min(available_at))::float8 as seconds
          from job where run_id = ${running.id} and status = 'queued' and available_at <= now()`.execute(db)
      : undefined;
    const lastRuns = await sql<{ kind: string; status: string; finished_at: Date }>`
      select distinct on (kind, status) kind, status, finished_at
      from run where status in ('completed', 'failed') and finished_at is not null
      order by kind, status, finished_at desc`.execute(db);
    const estate = await db
      .selectFrom("run")
      .select("health")
      .where("status", "=", "completed")
      .where("kind", "in", ["full", "incremental"])
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    const workers = await db
      .selectFrom("worker")
      .select((eb) => [
        eb.fn.countAll<number>().as("count"),
        eb.fn.coalesce(eb.fn.sum<number>("concurrency"), eb.lit(0)).as("slots"),
        eb.fn.coalesce(eb.fn.sum<number>("active_jobs"), eb.lit(0)).as("active"),
      ])
      .where("last_seen_at", ">", new Date(Date.now() - WORKER_ALIVE_MS))
      .executeTakeFirstOrThrow();
    // Not the queue of the run above: a fix can wait for a worker when no run is in progress.
    const wanted = (await jobsWanted(db)) + (await fixesWanted(db));
    const connections = await db.selectFrom("connection").selectAll().where("removed_at", "is", null).execute();
    const fixes = await db
      .selectFrom("fix_attempt")
      .select(["state", (eb) => eb.fn.countAll<number>().as("count")])
      .groupBy("state")
      .execute();
    const standing = await remediationStanding(db);
    const remediator = await remediatorRunning(db);
    const suspended = await suspensions(db);

    // Everything was read: only now is the last reading replaced, whole.
    for (const gauge of gauges) gauge.clear();
    for (const stage of STAGES) m.runStageInProgress.set({ stage }, running?.stage === stage ? 1 : 0);
    for (const status of ["queued", "active", "done", "dead"] as const) m.jobs.set({ status }, counts[status]);
    m.oldestQueued.set({}, Math.max(0, Number(oldest?.rows[0]?.seconds ?? 0)));
    for (const row of lastRuns.rows)
      m.lastRunFinished.set({ kind: row.kind, status: row.status }, Math.round(row.finished_at.getTime() / 1000));
    const repositories = (estate?.health as { repositories?: Record<string, number> } | undefined)?.repositories;
    if (repositories) {
      m.lastRunRepositories.set({ state: "in_scope" }, Number(repositories.inScope ?? 0));
      m.lastRunRepositories.set({ state: "planned" }, Number(repositories.planned ?? 0));
      m.lastRunRepositories.set({ state: "evaluated" }, Number(repositories.evaluated ?? 0));
      m.lastRunRepositories.set({ state: "failed" }, Number(repositories.failed ?? 0));
      m.lastRunRepositories.set({ state: "carried_forward" }, Number(repositories.carriedForward ?? 0));
    }
    m.workers.set({}, Number(workers.count));
    m.workerSlots.set({}, Number(workers.slots));
    m.workerActive.set({}, Number(workers.active));
    m.workerSlotsWanted.set({}, wanted);
    for (const connection of connections) {
      for (const [resource, limit] of Object.entries(connection.rate_limits ?? {})) {
        const labels = { connection: connection.id, resource };
        m.providerBudgetRemaining.set(labels, Number(limit.remaining));
        m.providerBudgetLimit.set(labels, Number(limit.limit));
        const reset = new Date(limit.resetAt).getTime();
        if (Number.isFinite(reset)) m.providerBudgetReset.set(labels, Math.round(reset / 1000));
      }
      if (connection.mode === "read-write")
        m.connectionWritable.set({ connection: connection.id }, effectiveMode(connection, remediator).mode === "read-write" ? 1 : 0);
    }
    const byState = new Map(fixes.map((row) => [row.state, Number(row.count)]));
    for (const state of FIX_STATES) m.fixes.set({ state }, byState.get(state) ?? 0);
    m.remediationPaused.set({}, standing.paused ? 1 : 0);
    m.remediationDryRun.set({}, standing.dryRun ? 1 : 0);
    for (const item of suspended) m.recipeAutoSuspended.set({ recipe: item.recipeId }, 1);
  }
}
