import { type Selectable, sql } from "kysely";

import { chunks, type Db, json, type Querier } from "./db.ts";
import type { JobPayload, JobTable } from "./schema.ts";

export type JobRow = Selectable<JobTable>;

export interface NewJob {
  runId: number;
  repositoryId: number;
  connectionId: string;
  needsContent: boolean;
  payload: JobPayload;
}

/** Add scan jobs. A repository has at most one job per run, so planning twice changes nothing. */
export async function enqueueJobs(db: Querier, jobs: readonly NewJob[]): Promise<number> {
  let inserted = 0;
  for (const batch of chunks(jobs, 1000)) {
    const result = await db
      .insertInto("job")
      .values(
        batch.map((job) => ({
          run_id: job.runId,
          repository_id: job.repositoryId,
          connection_id: job.connectionId,
          needs_content: job.needsContent,
          payload: json(job.payload),
        })),
      )
      .onConflict((conflict) => conflict.columns(["run_id", "repository_id"]).doNothing())
      .executeTakeFirst();
    inserted += Number(result.numInsertedOrUpdatedRows ?? 0);
  }
  return inserted;
}

/**
 * When a job can be taken, over `job j`, its run `r` and its connection `c`: it waits and is
 * due, or its worker let its lease run out; its run is in progress; and it does not need the
 * API of a paused connection. Said once, so that the count of what workers are wanted for
 * cannot say "nothing" while a worker that asked would be given a job.
 */
const JOB_CAN_BE_TAKEN = sql`r.status = 'running'
  and ((j.status = 'queued' and j.available_at <= now()) or (j.status = 'active' and j.leased_until < now()))
  and (not j.needs_content or c.paused_until is null or c.paused_until <= now())`;

/**
 * Take the next job, if there is one: a job that is waiting, or one whose worker let its lease
 * run out. `FOR UPDATE SKIP LOCKED` gives each job to exactly one caller however many ask at
 * once. Jobs that need a paused connection's API stay where they are.
 */
export async function claimJob(db: Db, workerId: string, leaseMs: number): Promise<JobRow | undefined> {
  const result = await sql<JobRow>`
    update job
    set status = 'active',
        attempts = attempts + 1,
        worker_id = ${workerId},
        leased_until = now() + ${leaseMs} * interval '1 millisecond',
        started_at = coalesce(started_at, now())
    where id = (
      select j.id
      from job j
      join run r on r.id = j.run_id
      join connection c on c.id = j.connection_id
      where ${JOB_CAN_BE_TAKEN}
      order by j.available_at, j.id
      for update of j skip locked
      limit 1
    )
    returning *`.execute(db);
  return result.rows[0];
}

/**
 * The jobs a worker holds or could take now: what there is for workers to do, whatever the
 * queue holds besides — a job that rests until a budget resets is not work yet.
 */
export async function jobsWanted(db: Querier): Promise<number> {
  const result = await sql<{ count: string }>`
    select count(*) as count
    from job j
    join run r on r.id = j.run_id
    join connection c on c.id = j.connection_id
    where (${JOB_CAN_BE_TAKEN}) or (r.status = 'running' and j.status = 'active' and j.leased_until >= now())`.execute(db);
  return Number(result.rows[0]?.count ?? 0);
}

/** Keep a job while it is being worked on. False when it is no longer this worker's. */
export async function extendLease(db: Db, jobId: number, workerId: string, leaseMs: number): Promise<boolean> {
  const result = await sql`
    update job set leased_until = now() + ${leaseMs} * interval '1 millisecond'
    where id = ${jobId} and worker_id = ${workerId} and status = 'active'`.execute(db);
  return Number(result.numAffectedRows ?? 0) === 1;
}

/**
 * Mark a job done. Called inside the transaction that writes its results, so that the two
 * happen together or not at all. False — and the caller rolls back — when the job was taken
 * over by another worker in the meantime.
 */
export async function completeJob(db: Querier, jobId: number, workerId: string, result: Record<string, unknown>): Promise<boolean> {
  const updated = await db
    .updateTable("job")
    .set({ status: "done", finished_at: new Date(), leased_until: null, result: json(result), last_error: null })
    .where("id", "=", jobId)
    .where("worker_id", "=", workerId)
    .where("status", "=", "active")
    .executeTakeFirst();
  return Number(updated.numUpdatedRows) === 1;
}

/** Put a job back, to be tried again after a delay. `refund` gives back the attempt, for waits that are nobody's fault. */
export async function releaseJob(
  db: Db,
  jobId: number,
  workerId: string,
  options: { delayMs: number; error?: string; refund?: boolean },
): Promise<void> {
  await sql`
    update job
    set status = 'queued',
        worker_id = null,
        leased_until = null,
        available_at = now() + ${options.delayMs} * interval '1 millisecond',
        attempts = attempts - ${options.refund ? 1 : 0},
        last_error = ${options.error?.slice(0, 2000) ?? null}
    where id = ${jobId} and worker_id = ${workerId} and status = 'active'`.execute(db);
}

/** Give up on a job. Its results are written by the caller in the same transaction. */
export async function buryJob(db: Querier, jobId: number, workerId: string, error: string): Promise<boolean> {
  const updated = await db
    .updateTable("job")
    .set({ status: "dead", finished_at: new Date(), leased_until: null, last_error: error.slice(0, 2000) })
    .where("id", "=", jobId)
    .where("worker_id", "=", workerId)
    .where("status", "=", "active")
    .executeTakeFirst();
  return Number(updated.numUpdatedRows) === 1;
}

export interface JobCounts {
  queued: number;
  active: number;
  done: number;
  dead: number;
}

export async function jobCounts(db: Querier, runId: number): Promise<JobCounts> {
  const rows = await db
    .selectFrom("job")
    .select(["status", (eb) => eb.fn.countAll<number>().as("count")])
    .where("run_id", "=", runId)
    .groupBy("status")
    .execute();
  const counts: JobCounts = { queued: 0, active: 0, done: 0, dead: 0 };
  for (const row of rows) counts[row.status] = Number(row.count);
  return counts;
}
