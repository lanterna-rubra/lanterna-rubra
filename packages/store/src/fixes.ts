import { type Selectable, sql, type Updateable } from "kysely";

import { type Db, json, type Querier } from "./db.ts";
import {
  type ConnectionTable,
  type FixAttemptTable,
  type FixEventTable,
  type FixState,
  LIVE_FIX_STATES,
  type RemediationSwitchTable,
  type RemediationTaskTable,
  type StoredChange,
  type StoredWriteAccess,
} from "./schema.ts";

export type FixAttemptRow = Selectable<FixAttemptTable>;
export type FixEventRow = Selectable<FixEventTable>;

const isLive = (state: FixState) => LIVE_FIX_STATES.includes(state);

// ---------------------------------------------------------------------------------------------
// Whether a connection may be written to
// ---------------------------------------------------------------------------------------------

/** What the provider grants, as found at an inventory sync. */
export async function saveWriteAccess(db: Querier, connectionId: string, access: Omit<StoredWriteAccess, "checkedAt">): Promise<void> {
  await db
    .updateTable("connection")
    .set({ write_access: json({ ...access, checkedAt: new Date().toISOString() }) })
    .where("id", "=", connectionId)
    .execute();
}

export interface EffectiveMode {
  mode: "read-only" | "read-write";
  /** Why it is read-only, in a sentence. Absent when it is read-write. */
  reason?: string;
  /** A word for the reason, for a program. */
  code?: "not_declared" | "not_granted" | "no_remediator" | "removed";
  missing?: string[];
  workflows: boolean;
}

/**
 * The mode in effect: the lesser of what the control repo declares and what the provider
 * grants — and read-only whenever no remediator is there to do the writing.
 */
export function effectiveMode(
  connection: Pick<Selectable<ConnectionTable>, "mode" | "allow_workflows" | "write_access" | "removed_at">,
  remediatorRunning: boolean,
): EffectiveMode {
  const readOnly = (code: NonNullable<EffectiveMode["code"]>, reason: string, missing?: string[]): EffectiveMode => ({
    mode: "read-only",
    code,
    reason,
    workflows: false,
    ...(missing && missing.length > 0 ? { missing } : {}),
  });
  if (connection.removed_at !== null) return readOnly("removed", "The connection is no longer in the control repo.");
  if (connection.mode !== "read-write")
    return readOnly("not_declared", 'The connection is not declared read-write in lanterna-rubra.yml (mode: "read-write").');
  const access = connection.write_access;
  if (!access) return readOnly("not_granted", "What the provider grants is not known yet: it is found out at the next inventory sync.");
  if (!access.granted)
    return readOnly(
      "not_granted",
      access.reason ?? `The provider does not grant the permissions writing needs: ${access.missing.join(", ")}.`,
      access.missing,
    );
  if (!remediatorRunning) return readOnly("no_remediator", "No process with the remediator role is running.");
  return { mode: "read-write", workflows: connection.allow_workflows && access.workflows };
}

export const REMEDIATOR_LEASE = "remediator";

/** Whether a remediator holds its lease now. */
export async function remediatorRunning(db: Querier): Promise<boolean> {
  const row = await db
    .selectFrom("lease")
    .select("holder")
    .where("name", "=", REMEDIATOR_LEASE)
    .where("expires_at", ">", new Date())
    .executeTakeFirst();
  return row !== undefined;
}

// ---------------------------------------------------------------------------------------------
// Switches
// ---------------------------------------------------------------------------------------------

export const PAUSE_SWITCH = "paused";
/** `auto` is suspended for the recipe. */
export const recipeSwitch = (recipeId: string) => `recipe:${recipeId}`;
/** Not a switch that stops anything: when the recipe was last resumed. What was declined before then is not held against it again. */
export const resumedMark = (recipeId: string) => `resumed:${recipeId}`;

export async function switches(db: Querier): Promise<Selectable<RemediationSwitchTable>[]> {
  return db.selectFrom("remediation_switch").selectAll().orderBy("name").execute();
}

export async function isSwitched(db: Querier, name: string): Promise<boolean> {
  return (await db.selectFrom("remediation_switch").select("name").where("name", "=", name).executeTakeFirst()) !== undefined;
}

/** Set a switch. False when it was set already. */
export async function setSwitch(
  db: Querier,
  name: string,
  by: string,
  reason?: string,
  detail: Record<string, unknown> = {},
): Promise<boolean> {
  const inserted = await db
    .insertInto("remediation_switch")
    .values({ name, set_by: by, reason: reason ?? null, detail: json(detail) })
    .onConflict((conflict) => conflict.column("name").doNothing())
    .executeTakeFirst();
  return Number(inserted.numInsertedOrUpdatedRows ?? 0) === 1;
}

/** Set a switch, or set it anew: who, when and why are those of this call. */
export async function resetSwitch(
  db: Querier,
  name: string,
  by: string,
  reason?: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await db
    .insertInto("remediation_switch")
    .values({ name, set_by: by, reason: reason ?? null, detail: json(detail) })
    .onConflict((conflict) =>
      conflict.column("name").doUpdateSet({ set_by: by, set_at: new Date(), reason: reason ?? null, detail: json(detail) }),
    )
    .execute();
}

/** Clear a switch. False when it was not set. */
export async function clearSwitch(db: Querier, name: string): Promise<boolean> {
  const deleted = await db.deleteFrom("remediation_switch").where("name", "=", name).executeTakeFirst();
  return Number(deleted.numDeletedRows) === 1;
}

// ---------------------------------------------------------------------------------------------
// The record of a fix
// ---------------------------------------------------------------------------------------------

export interface NewFixAttempt {
  repositoryId: number;
  recipeId: string;
  connectionId: string;
  findingId?: number | null;
  requestedBy: string;
  origin: FixAttemptRow["origin"];
  campaignId?: number;
  previewOnly?: boolean;
  overrideCooldown?: boolean;
  runId?: number;
  /** Whether a worker may take it at once. */
  available?: boolean;
  cause?: string;
}

/** A fix for the pair is under way already. */
export class FixInProgressError extends Error {
  override readonly name = "FixInProgressError";
  constructor(readonly attempt: FixAttemptRow) {
    super(`A fix for this recipe in this repository is under way already (attempt ${attempt.id}, ${attempt.state})`);
  }
}

async function inTransaction<T>(db: Querier, body: (tx: Querier) => Promise<T>): Promise<T> {
  return db.isTransaction ? body(db) : (db as Db).transaction().execute(body);
}

export async function liveAttempt(db: Querier, repositoryId: number, recipeId: string): Promise<FixAttemptRow | undefined> {
  return db
    .selectFrom("fix_attempt")
    .selectAll()
    .where("repository_id", "=", repositoryId)
    .where("recipe_id", "=", recipeId)
    .where("ended_at", "is", null)
    .executeTakeFirst();
}

/**
 * Record that a fix was asked for. The index on live attempts makes the second of two requests
 * for the same pair fail, whoever makes them and however close together.
 */
export async function createFixAttempt(db: Querier, input: NewFixAttempt): Promise<FixAttemptRow> {
  const inserted = await inTransaction(db, async (tx) => {
    const row = await tx
      .insertInto("fix_attempt")
      .values({
        repository_id: input.repositoryId,
        recipe_id: input.recipeId,
        connection_id: input.connectionId,
        finding_id: input.findingId ?? null,
        requested_by: input.requestedBy,
        origin: input.origin,
        campaign_id: input.campaignId ?? null,
        preview_only: input.previewOnly ?? false,
        override_cooldown: input.overrideCooldown ?? false,
        run_id: input.runId ?? null,
        first_run_id: input.runId ?? null,
        state: "requested",
        available_at: input.available ? new Date() : null,
      })
      .onConflict((conflict) => conflict.columns(["repository_id", "recipe_id"]).where("ended_at", "is", null).doNothing())
      .returningAll()
      .executeTakeFirst();
    if (!row) return undefined;
    await tx
      .insertInto("fix_event")
      .values({
        attempt_id: row.id,
        from_state: null,
        to_state: "requested",
        cause: input.cause ?? `asked for by ${input.requestedBy}`,
        detail: null,
      })
      .execute();
    return row;
  });
  if (inserted) return inserted;
  const existing = await liveAttempt(db, input.repositoryId, input.recipeId);
  if (existing) throw new FixInProgressError(existing);
  // It ended between the two statements: ask again.
  return createFixAttempt(db, input);
}

export interface FixChange {
  from: FixState | readonly FixState[];
  to: FixState;
  /** What made it change, in a sentence. Kept in the attempt's history. */
  cause: string;
  /** Shown with the attempt as the reason for its state. Defaults to nothing. */
  reason?: string | null;
  detail?: Record<string, unknown>;
  set?: Updateable<FixAttemptTable>;
  at?: Date;
}

/**
 * Change the state of a fix and record why, as one fact. Undefined — and nothing changed — when
 * the attempt is not in a state the change starts from: somebody else got there first.
 */
export async function changeFix(db: Querier, id: number, change: FixChange): Promise<FixAttemptRow | undefined> {
  const from = typeof change.from === "string" ? [change.from] : change.from;
  return inTransaction(db, async (tx) => {
    const current = await tx.selectFrom("fix_attempt").select("state").where("id", "=", id).forUpdate().executeTakeFirst();
    if (!current || !from.includes(current.state)) return undefined;
    const row = await tx
      .updateTable("fix_attempt")
      .set({
        ...change.set,
        state: change.to,
        reason: change.reason ?? null,
        ...(isLive(change.to) ? {} : { ended_at: change.at ?? new Date(), worker_id: null, leased_until: null }),
      })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await tx
      .insertInto("fix_event")
      .values({
        attempt_id: id,
        from_state: current.state,
        to_state: change.to,
        cause: change.cause,
        detail: change.detail ? json(change.detail) : null,
        ...(change.at ? { at: change.at } : {}),
      })
      .execute();
    return row;
  });
}

/** Something happened to a fix that did not change its state: it is part of its history all the same. */
export async function noteFix(
  db: Querier,
  attempt: Pick<FixAttemptRow, "id" | "state">,
  cause: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  await db
    .insertInto("fix_event")
    .values({ attempt_id: attempt.id, from_state: attempt.state, to_state: attempt.state, cause, detail: detail ? json(detail) : null })
    .execute();
}

export async function getFixAttempt(db: Querier, id: number): Promise<FixAttemptRow | undefined> {
  return db.selectFrom("fix_attempt").selectAll().where("id", "=", id).executeTakeFirst();
}

export async function fixEvents(db: Querier, attemptId: number): Promise<FixEventRow[]> {
  return db.selectFrom("fix_event").selectAll().where("attempt_id", "=", attemptId).orderBy("id").execute();
}

// ---------------------------------------------------------------------------------------------
// Generation: a worker takes an attempt, as it takes a job
// ---------------------------------------------------------------------------------------------

/** Let workers take the attempts a run has asked for. */
export async function releaseFixAttempts(db: Querier, ids: readonly number[]): Promise<void> {
  if (ids.length === 0) return;
  await db
    .updateTable("fix_attempt")
    .set({ available_at: new Date() })
    .where("id", "in", ids)
    .where("state", "=", "requested")
    .where("available_at", "is", null)
    .execute();
}

/** When a fix can be taken to be generated, over `fix_attempt a` and its connection `c`. Said once, as for a job. */
const FIX_CAN_BE_TAKEN = sql`((a.state = 'requested' and a.available_at <= now()) or (a.state = 'generating' and a.leased_until < now()))
  and (c.paused_until is null or c.paused_until <= now())`;

/** The fixes a worker is generating or could take now. One can wait outside any run: the remediator asks for a fix again. */
export async function fixesWanted(db: Querier): Promise<number> {
  const result = await sql<{ count: string }>`
    select count(*) as count
    from fix_attempt a
    join connection c on c.id = a.connection_id
    where (${FIX_CAN_BE_TAKEN}) or (a.state = 'generating' and a.leased_until >= now())`.execute(db);
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Take the next fix to generate: one that waits, or one whose worker let its lease run out.
 * Each goes to exactly one caller, and none whose connection is paused.
 */
export async function claimFix(db: Db, workerId: string, leaseMs: number): Promise<FixAttemptRow | undefined> {
  return db.transaction().execute(async (tx) => {
    const next = await sql<{ id: number; state: FixState }>`
      select a.id, a.state
      from fix_attempt a
      join connection c on c.id = a.connection_id
      where ${FIX_CAN_BE_TAKEN}
      order by a.available_at, a.id
      for update of a skip locked
      limit 1`.execute(tx);
    const found = next.rows[0];
    if (!found) return undefined;
    const row = await sql<FixAttemptRow>`
      update fix_attempt
      set state = 'generating', attempts = attempts + 1, worker_id = ${workerId},
          leased_until = now() + ${leaseMs} * interval '1 millisecond'
      where id = ${found.id}
      returning *`.execute(tx);
    if (found.state === "requested") {
      await tx
        .insertInto("fix_event")
        .values({
          attempt_id: found.id,
          from_state: "requested",
          to_state: "generating",
          cause: `taken by worker ${workerId}`,
          detail: null,
        })
        .execute();
    }
    return row.rows[0];
  });
}

export async function extendFixLease(db: Db, id: number, workerId: string, leaseMs: number): Promise<boolean> {
  const result = await sql`
    update fix_attempt set leased_until = now() + ${leaseMs} * interval '1 millisecond'
    where id = ${id} and worker_id = ${workerId} and state = 'generating'`.execute(db);
  return Number(result.numAffectedRows ?? 0) === 1;
}

/** Put a fix back to be generated later. `refund` gives back the attempt, for waits that are nobody's fault. */
export async function releaseFix(
  db: Db,
  id: number,
  workerId: string,
  options: { delayMs: number; error?: string; refund?: boolean },
): Promise<void> {
  await sql`
    update fix_attempt
    set state = 'requested', worker_id = null, leased_until = null,
        available_at = now() + ${options.delayMs} * interval '1 millisecond',
        attempts = attempts - ${options.refund ? 1 : 0},
        reason = ${options.error?.slice(0, 2000) ?? null}
    where id = ${id} and worker_id = ${workerId} and state = 'generating'`.execute(db);
}

export interface GeneratedFix {
  catalogVersionId: number;
  recipeDigest: string;
  /** The recipe and its parameters in this repository, as one hash. */
  fixBasis: string;
  recipeVersion: string;
  baseSha: string;
  hash: string;
  files: StoredChange[];
  diff: string;
  title: string;
  body: string;
  message?: string;
  evidence?: Array<{ path?: string; line?: number; detail: string }>;
}

/**
 * What a worker found, stored with the end of its hold on the attempt. Undefined when the
 * attempt is no longer this worker's.
 */
export async function finishFix(
  db: Db,
  id: number,
  workerId: string,
  outcome:
    | { state: "verified" | "dry_run"; fix: GeneratedFix; cause: string; reason?: string }
    | {
        state: "rejected" | "not_needed" | "failed";
        cause: string;
        reason: string;
        catalogVersionId?: number;
        baseSha?: string | null;
        recipeDigest?: string;
        fixBasis?: string;
      },
  at = new Date(),
): Promise<FixAttemptRow | undefined> {
  return db.transaction().execute(async (tx) => {
    const held = await tx
      .selectFrom("fix_attempt")
      .select("id")
      .where("id", "=", id)
      .where("worker_id", "=", workerId)
      .where("state", "=", "generating")
      .forUpdate()
      .executeTakeFirst();
    if (!held) return undefined;
    const set: Updateable<FixAttemptTable> = { worker_id: null, leased_until: null, generated_at: at };
    if ("fix" in outcome) {
      const { fix } = outcome;
      const count = (action: StoredChange["action"]) => fix.files.filter((file) => file.action === action).length;
      Object.assign(set, {
        catalog_version_id: fix.catalogVersionId,
        recipe_digest: fix.recipeDigest,
        fix_basis: fix.fixBasis,
        recipe_version: fix.recipeVersion,
        base_sha: fix.baseSha,
        change_set_hash: fix.hash,
        change_set: json({ files: fix.files }),
        diff: fix.diff,
        title: fix.title,
        body: fix.body,
        stats: json({
          files: fix.files.length,
          bytes: fix.files.reduce((sum, file) => sum + (file.content === null ? 0 : Buffer.byteLength(file.content)), 0),
          created: count("create"),
          modified: count("modify"),
          deleted: count("delete"),
        }),
        finding_message: fix.message ?? null,
        finding_evidence: json(fix.evidence ?? []),
      } satisfies Updateable<FixAttemptTable>);
    } else {
      if (outcome.catalogVersionId !== undefined) set.catalog_version_id = outcome.catalogVersionId;
      if (outcome.baseSha !== undefined) set.base_sha = outcome.baseSha;
      // Kept for a fix that was refused too: the same refusal is not asked for again until one of them changes.
      if (outcome.recipeDigest !== undefined) set.recipe_digest = outcome.recipeDigest;
      if (outcome.fixBasis !== undefined) set.fix_basis = outcome.fixBasis;
    }
    return changeFix(tx, id, { from: "generating", to: outcome.state, cause: outcome.cause, reason: outcome.reason ?? null, set, at });
  });
}

// ---------------------------------------------------------------------------------------------
// Delivery: the remediator takes a verified attempt
// ---------------------------------------------------------------------------------------------

/**
 * Take the next fix to deliver: a verified one, or one whose delivery was begun and never
 * finished. `holdMs` is how long it stays taken if the process that took it disappears.
 */
export async function claimDelivery(db: Db, holdMs: number): Promise<FixAttemptRow | undefined> {
  return db.transaction().execute(async (tx) => {
    const next = await sql<{ id: number; state: FixState }>`
      select id, state from fix_attempt
      where ((state = 'verified' and not preview_only) or state = 'delivering')
        and (deliver_after is null or deliver_after <= now())
      order by id
      for update skip locked
      limit 1`.execute(tx);
    const found = next.rows[0];
    if (!found) return undefined;
    const row = await sql<FixAttemptRow>`
      update fix_attempt
      set state = 'delivering', delivery_attempts = delivery_attempts + 1,
          deliver_after = now() + ${holdMs} * interval '1 millisecond'
      where id = ${found.id}
      returning *`.execute(tx);
    if (found.state === "verified") {
      await tx
        .insertInto("fix_event")
        .values({ attempt_id: found.id, from_state: "verified", to_state: "delivering", cause: "delivery begun", detail: null })
        .execute();
    }
    return row.rows[0];
  });
}

/** Leave a delivery to be tried again later. */
export async function postponeDelivery(db: Querier, id: number, delayMs: number, why: string): Promise<void> {
  await sql`
    update fix_attempt set deliver_after = now() + ${delayMs} * interval '1 millisecond', reason = ${why.slice(0, 2000)}
    where id = ${id} and state = 'delivering'`.execute(db);
}

// ---------------------------------------------------------------------------------------------
// What the scheduler asks of the remediator
// ---------------------------------------------------------------------------------------------

export type RemediationTaskRow = Selectable<RemediationTaskTable>;

export async function requestReconcile(
  db: Querier,
  input: { runId?: number; scope?: { repositoryId?: number; recipeId?: string } },
): Promise<RemediationTaskRow> {
  return db
    .insertInto("remediation_task")
    .values({ run_id: input.runId ?? null, kind: "reconcile", scope: json(input.scope ?? {}) })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function getRemediationTask(db: Querier, id: number): Promise<RemediationTaskRow | undefined> {
  return db.selectFrom("remediation_task").selectAll().where("id", "=", id).executeTakeFirst();
}

export async function nextRemediationTask(db: Querier): Promise<RemediationTaskRow | undefined> {
  return db
    .selectFrom("remediation_task")
    .selectAll()
    .where("status", "in", ["queued", "active"])
    .orderBy("id")
    .limit(1)
    .executeTakeFirst();
}

export async function finishRemediationTask(
  db: Querier,
  id: number,
  outcome: { result?: Record<string, unknown>; error?: string },
): Promise<void> {
  await db
    .updateTable("remediation_task")
    .set({
      status: outcome.error === undefined ? "done" : "failed",
      result: outcome.result ? json(outcome.result) : null,
      error: outcome.error ?? null,
      finished_at: new Date(),
    })
    .where("id", "=", id)
    .execute();
}

// ---------------------------------------------------------------------------------------------
// Findings and their fixes
// ---------------------------------------------------------------------------------------------

/** A pull request was declined: none is opened by itself for the finding before `until`. */
export async function declineFinding(db: Querier, findingId: number, until: Date): Promise<void> {
  await db.updateTable("finding").set({ declined_until: until }).where("id", "=", findingId).where("closed_at", "is", null).execute();
}

/**
 * Settle what merged pull requests did. One whose finding has closed as fixed since it was
 * opened fixed it; one whose finding is still open after a run evaluated the repository again
 * had no effect. `scope` keeps a run from judging repositories it did not look at.
 */
export async function settleMerged(
  db: Querier,
  runId: number,
  scope: { repositoryId?: number; recipeId?: string } = {},
): Promise<{ fixed: number; withoutEffect: number }> {
  const repository = scope.repositoryId === undefined ? sql`true` : sql`a.repository_id = ${scope.repositoryId}`;
  const recipe = scope.recipeId === undefined ? sql`true` : sql`a.recipe_id = ${scope.recipeId}`;
  const fixed = await sql<{ id: number; finding_id: number }>`
    update fix_attempt a set effect = 'fixed'
    from finding f
    where f.id = a.finding_id and a.state = 'merged' and a.effect is null
      and f.close_reason = 'fixed' and f.closed_at >= a.opened_at
      and ${repository} and ${recipe}
    returning a.id, a.finding_id`.execute(db);
  for (const row of fixed.rows) {
    await db
      .updateTable("finding")
      .set({ fixed_by_attempt_id: row.id })
      .where("id", "=", row.finding_id)
      .where("fixed_by_attempt_id", "is", null)
      .execute();
  }
  // Learned of in an earlier run, so this run has evaluated what was merged — and it still fails,
  // or the finding went some other way.
  const none = await sql`
    update fix_attempt a set effect = 'none'
    where a.state = 'merged' and a.effect is null and a.run_id is not null and a.run_id < ${runId}
      and ${repository} and ${recipe}`.execute(db);
  return { fixed: fixed.rows.length, withoutEffect: Number(none.numAffectedRows ?? 0) };
}

/** Forget the content of change sets whose fix ended long enough ago. The hash stays. */
export async function pruneChangeSets(db: Querier, before: Date): Promise<number> {
  const pruned = await db
    .updateTable("fix_attempt")
    .set({ change_set: null, diff: null })
    .where("ended_at", "<", before)
    .where("change_set", "is not", null)
    .executeTakeFirst();
  return Number(pruned.numUpdatedRows);
}
