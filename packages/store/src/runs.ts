import { type Selectable, sql } from "kysely";

import { type Db, json, type Querier } from "./db.ts";
import type { RunKind, RunParams, RunTable, WorkerTable } from "./schema.ts";

export type RunRow = Selectable<RunTable>;

export interface NewRun {
  kind: RunKind;
  trigger: RunTable["trigger"];
  requestedBy?: string;
  params?: RunParams;
  scheduledFor?: Date;
  /** `skipped` records a scheduled run that did not happen because another was in progress. */
  status?: "pending" | "skipped";
  error?: string;
}

export async function createRun(db: Querier, run: NewRun): Promise<RunRow> {
  return db
    .insertInto("run")
    .values({
      kind: run.kind,
      status: run.status ?? "pending",
      trigger: run.trigger,
      requested_by: run.requestedBy ?? null,
      params: json(run.params ?? {}),
      scheduled_for: run.scheduledFor ?? null,
      error: run.error ?? null,
      finished_at: run.status === "skipped" ? new Date() : null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

/**
 * Record the run that is due at a scheduled moment. Returns nothing when a run for that moment
 * already exists: two schedulers that both believe they lead still create one run.
 */
export async function createScheduledRun(
  db: Querier,
  run: Omit<NewRun, "trigger" | "scheduledFor"> & { scheduledFor: Date },
): Promise<RunRow | undefined> {
  return db
    .insertInto("run")
    .values({
      kind: run.kind,
      status: run.status ?? "pending",
      trigger: "schedule",
      requested_by: null,
      params: json({}),
      scheduled_for: run.scheduledFor,
      error: run.error ?? null,
      finished_at: run.status === "skipped" ? new Date() : null,
    })
    .onConflict((conflict) => conflict.column("scheduled_for").where("trigger", "=", "schedule").doNothing())
    .returningAll()
    .executeTakeFirst();
}

export async function lastScheduledFor(db: Querier): Promise<Date | undefined> {
  const row = await db
    .selectFrom("run")
    .select("scheduled_for")
    .where("trigger", "=", "schedule")
    .orderBy("scheduled_for", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.scheduled_for ?? undefined;
}

export async function getRun(db: Querier, id: number): Promise<RunRow | undefined> {
  return db.selectFrom("run").selectAll().where("id", "=", id).executeTakeFirst();
}

/** The run in progress or, failing that, the oldest one waiting. Runs never overlap. */
export async function nextRun(db: Db): Promise<RunRow | undefined> {
  const running = await db.selectFrom("run").selectAll().where("status", "=", "running").orderBy("id").limit(1).executeTakeFirst();
  if (running) return running;
  return db.selectFrom("run").selectAll().where("status", "=", "pending").orderBy("id").limit(1).executeTakeFirst();
}

export async function hasOpenRun(db: Querier): Promise<boolean> {
  return (await db.selectFrom("run").select("id").where("status", "in", ["pending", "running"]).limit(1).executeTakeFirst()) !== undefined;
}

export async function updateRun(
  db: Querier,
  id: number,
  patch: Partial<{
    status: RunTable["status"];
    stage: string | null;
    catalog_version_id: number;
    error: string | null;
    clock: Date;
    started_at: Date;
    finished_at: Date;
    health: Record<string, unknown>;
  }>,
): Promise<void> {
  const { health, ...rest } = patch;
  await db
    .updateTable("run")
    .set({ ...rest, ...(health === undefined ? {} : { health: json(health) }) })
    .where("id", "=", id)
    .execute();
}

/**
 * Give a run its trace context, unless it has one: whoever asks gets the one that is stored,
 * so that two schedulers that both believe they lead still write to one trace.
 */
export async function ensureRunTrace(db: Querier, id: number, traceparent: string): Promise<string> {
  const row = await db
    .updateTable("run")
    .set({ trace: sql`coalesce(trace, ${traceparent})` })
    .where("id", "=", id)
    .returning("trace")
    .executeTakeFirst();
  return row?.trace ?? traceparent;
}

/** Record that a stage started or finished. Merged into the run's `stages` map atomically. */
export async function recordStage(
  db: Querier,
  id: number,
  stage: string,
  entry: { startedAt: string; finishedAt?: string; detail?: Record<string, unknown> },
): Promise<void> {
  await db
    .updateTable("run")
    .set({ stage, stages: sql`stages || ${json({ [stage]: entry })}::jsonb` })
    .where("id", "=", id)
    .execute();
}

export async function lastCompletedRun(db: Db, kind?: RunKind): Promise<RunRow | undefined> {
  let query = db.selectFrom("run").selectAll().where("status", "=", "completed");
  if (kind) query = query.where("kind", "=", kind);
  return query.orderBy("id", "desc").limit(1).executeTakeFirst();
}

/**
 * Take or renew a named lease. Exactly one holder has it at a time; it passes to someone else
 * only after it expired, which is how a standby scheduler takes over from one that disappeared.
 */
export async function acquireLease(db: Db, name: string, holder: string, ttlMs: number): Promise<boolean> {
  const result = await sql<{ holder: string }>`
    insert into lease (name, holder, expires_at)
    values (${name}, ${holder}, now() + ${ttlMs} * interval '1 millisecond')
    on conflict (name) do update
      set holder = excluded.holder, expires_at = excluded.expires_at
      where lease.holder = excluded.holder or lease.expires_at < now()
    returning holder`.execute(db);
  return result.rows[0]?.holder === holder;
}

export async function releaseLease(db: Db, name: string, holder: string): Promise<void> {
  await db.deleteFrom("lease").where("name", "=", name).where("holder", "=", holder).execute();
}

export async function leaseHolder(db: Db, name: string): Promise<string | undefined> {
  return (await db.selectFrom("lease").select("holder").where("name", "=", name).where("expires_at", ">", new Date()).executeTakeFirst())
    ?.holder;
}

export interface AuditEntry {
  actor: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  detail?: Record<string, unknown>;
}

export async function audit(db: Querier, entry: AuditEntry): Promise<void> {
  await db
    .insertInto("audit_log")
    .values({
      actor: entry.actor,
      action: entry.action,
      resource_type: entry.resourceType ?? null,
      resource_id: entry.resourceId ?? null,
      detail: entry.detail === undefined ? null : json(entry.detail),
    })
    .execute();
}

/** A worker saying it is alive. Informational: job ownership is decided by leases, not by this. */
export async function heartbeat(db: Db, worker: Omit<Selectable<WorkerTable>, "last_seen_at">): Promise<void> {
  const now = new Date();
  await db
    .insertInto("worker")
    .values({ ...worker, last_seen_at: now })
    .onConflict((conflict) =>
      conflict
        .column("id")
        .doUpdateSet({ active_jobs: worker.active_jobs, last_seen_at: now, concurrency: worker.concurrency, isolation: worker.isolation }),
    )
    .execute();
}

export async function removeWorker(db: Db, id: string): Promise<void> {
  await db.deleteFrom("worker").where("id", "=", id).execute();
}
