import { sql } from "kysely";

import { chunks, type Db, json, type Querier } from "./db.ts";

export interface StoredState {
  fingerprint: string;
  status: string;
}

/** Stored fingerprint and raw status of every result of the given repositories. What planning compares against. */
export async function loadStates(db: Querier, repositoryIds: readonly number[]): Promise<Map<number, Map<string, StoredState>>> {
  const out = new Map<number, Map<string, StoredState>>();
  for (const batch of chunks(repositoryIds, 2000)) {
    const rows = await db
      .selectFrom("result_state")
      .select(["repository_id", "recipe_id", "fingerprint", "raw_status"])
      .where("repository_id", "in", batch)
      .execute();
    for (const row of rows) {
      let states = out.get(row.repository_id);
      if (!states) {
        states = new Map();
        out.set(row.repository_id, states);
      }
      states.set(row.recipe_id, { fingerprint: row.fingerprint, status: row.raw_status });
    }
  }
  return out;
}

export interface ResultWrite {
  recipeId: string;
  recipeDigest: string;
  fingerprint: string;
  status: string;
  message?: string;
  evidence: Array<{ path?: string; line?: number; detail: string }>;
  evidenceTruncated?: boolean;
  blockedBy?: string[];
  error?: { kind: string; message: string };
  logs?: Array<{ level: string; message: string; fields?: Record<string, unknown> }>;
  durationMs: number;
  /** A result that would have been carried forward came out differently. */
  inconsistent?: boolean;
  /**
   * The evaluation found what is stored, about the same inputs, and had nothing to say (S16):
   * the result's "last verified" time moves, and no evaluation record is kept. A full run
   * confirms nearly everything; a record for each says only "still the same".
   */
  confirmed?: boolean;
  /** What policies and exemptions make of the status. Without it the result counts as it is and belongs to no policy. */
  governed?: GovernedColumns;
}

/** The columns of a result that are derived from policies and exemptions. */
export interface GovernedColumns {
  effective: string;
  enforcement: "advisory" | "enforced" | null;
  weight: number | null;
  policy: string | null;
  exemptionId: string | null;
}

export interface WriteResultsInput {
  runId: number;
  jobId?: number;
  repositoryId: number;
  headSha: string | null;
  at: Date;
  results: readonly ResultWrite[];
}

/**
 * Persist the results of one repository. Run inside a transaction: the state of each pair is
 * updated in place, a transition is appended wherever the effective status changed, and an
 * evaluation row is kept for each recipe that ran — except where the result only confirms what
 * was stored ({@link ResultWrite.confirmed}).
 *
 * Raw and effective status are both stored: what the recipe found, and what counts once an
 * exemption is taken into account. A transition is a change of the effective one.
 *
 * The repository is marked as needing its score derived again; the effective-status stage of
 * the run does that.
 */
export async function writeResults(tx: Querier, input: WriteResultsInput): Promise<{ transitions: number }> {
  if (input.results.length === 0) return { transitions: 0 };
  const ids = input.results.map((result) => result.recipeId);
  const previous = new Map(
    (
      await tx
        .selectFrom("result_state")
        .select(["recipe_id", "effective_status"])
        .where("repository_id", "=", input.repositoryId)
        .where("recipe_id", "in", ids)
        .forUpdate()
        .execute()
    ).map((row) => [row.recipe_id, row.effective_status]),
  );

  for (const batch of chunks(input.results, 500)) {
    await tx
      .insertInto("result_state")
      .values(
        batch.map((result) => ({
          repository_id: input.repositoryId,
          recipe_id: result.recipeId,
          raw_status: result.status,
          effective_status: result.governed?.effective ?? result.status,
          enforcement: result.governed?.enforcement ?? null,
          weight: result.governed?.weight ?? null,
          policy: result.governed?.policy ?? null,
          exemption_id: result.governed?.exemptionId ?? null,
          fingerprint: result.fingerprint,
          head_sha: input.headSha,
          recipe_digest: result.recipeDigest,
          run_id: input.runId,
          since: input.at,
          evaluated_at: input.at,
          message: result.message ?? null,
          evidence: json(result.evidence),
          evidence_truncated: result.evidenceTruncated ?? false,
          blocked_by: result.blockedBy ? json(result.blockedBy) : null,
          error: result.error ? json(result.error) : null,
        })),
      )
      .onConflict((conflict) =>
        conflict.columns(["repository_id", "recipe_id"]).doUpdateSet((eb) => ({
          raw_status: eb.ref("excluded.raw_status"),
          effective_status: eb.ref("excluded.effective_status"),
          enforcement: eb.ref("excluded.enforcement"),
          weight: eb.ref("excluded.weight"),
          policy: eb.ref("excluded.policy"),
          exemption_id: eb.ref("excluded.exemption_id"),
          fingerprint: eb.ref("excluded.fingerprint"),
          head_sha: eb.ref("excluded.head_sha"),
          recipe_digest: eb.ref("excluded.recipe_digest"),
          run_id: eb.ref("excluded.run_id"),
          // "Since" moves only when the status that counts changed.
          since: sql`case when result_state.effective_status = excluded.effective_status then result_state.since else excluded.since end`,
          evaluated_at: eb.ref("excluded.evaluated_at"),
          message: eb.ref("excluded.message"),
          evidence: eb.ref("excluded.evidence"),
          evidence_truncated: eb.ref("excluded.evidence_truncated"),
          blocked_by: eb.ref("excluded.blocked_by"),
          error: eb.ref("excluded.error"),
        })),
      )
      .execute();
  }

  const effective = (result: ResultWrite) => result.governed?.effective ?? result.status;
  const transitions = input.results.filter((result) => previous.get(result.recipeId) !== effective(result));
  for (const batch of chunks(transitions, 1000)) {
    await tx
      .insertInto("result_transition")
      .values(
        batch.map((result) => ({
          repository_id: input.repositoryId,
          recipe_id: result.recipeId,
          from_status: previous.get(result.recipeId) ?? null,
          to_status: effective(result),
          run_id: input.runId,
          head_sha: input.headSha,
          recipe_digest: result.recipeDigest,
          at: input.at,
        })),
      )
      .execute();
  }

  const recorded = input.results.filter((result) => !result.confirmed);
  for (const batch of chunks(recorded, 1000)) {
    await tx
      .insertInto("evaluation")
      .values(
        batch.map((result) => ({
          run_id: input.runId,
          job_id: input.jobId ?? null,
          repository_id: input.repositoryId,
          recipe_id: result.recipeId,
          status: result.status,
          fingerprint: result.fingerprint,
          head_sha: input.headSha,
          recipe_digest: result.recipeDigest,
          duration_ms: Math.max(0, Math.round(result.durationMs)),
          message: result.message ?? null,
          error: result.error ? json(result.error) : null,
          logs: result.logs && result.logs.length > 0 ? json(result.logs) : null,
          inconsistent: result.inconsistent ?? false,
          created_at: input.at,
        })),
      )
      .execute();
  }
  await tx
    .insertInto("repository_score")
    .values({ repository_id: input.repositoryId, dirty: true })
    .onConflict((conflict) => conflict.column("repository_id").doUpdateSet({ dirty: true }))
    .execute();
  return { transitions: transitions.length };
}

/**
 * Add a job's evaluations to the run's per-recipe counters and suspend any recipe that now
 * errors on more than `errorRatio` of at least `minSample` evaluations (SPEC §5.5).
 * Returns the recipes suspended by this call.
 */
export async function recordRecipeStats(
  tx: Querier,
  runId: number,
  stats: ReadonlyMap<string, { evaluated: number; errors: number }>,
  breaker: { errorRatio: number; minSample: number },
): Promise<string[]> {
  if (stats.size === 0) return [];
  // In recipe order, so that two jobs finishing together take the row locks in the same order.
  const rows = [...stats.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  for (const batch of chunks(rows, 1000)) {
    await tx
      .insertInto("run_recipe_stat")
      .values(batch.map(([recipeId, stat]) => ({ run_id: runId, recipe_id: recipeId, evaluated: stat.evaluated, errors: stat.errors })))
      .onConflict((conflict) =>
        conflict.columns(["run_id", "recipe_id"]).doUpdateSet({
          evaluated: sql`run_recipe_stat.evaluated + excluded.evaluated`,
          errors: sql`run_recipe_stat.errors + excluded.errors`,
        }),
      )
      .execute();
  }
  const suspended = await sql<{ recipe_id: string }>`
    update run_recipe_stat
    set suspended_at = now()
    where run_id = ${runId}
      and suspended_at is null
      and evaluated >= ${breaker.minSample}
      and errors > evaluated * ${breaker.errorRatio}::float8
      and recipe_id in (${sql.join(rows.map(([recipeId]) => recipeId))})
    returning recipe_id`.execute(tx);
  return suspended.rows.map((row) => row.recipe_id);
}

export async function suspendedRecipes(db: Querier, runId: number): Promise<string[]> {
  const rows = await db
    .selectFrom("run_recipe_stat")
    .select("recipe_id")
    .where("run_id", "=", runId)
    .where("suspended_at", "is not", null)
    .orderBy("recipe_id")
    .execute();
  return rows.map((row) => row.recipe_id);
}

/** Delete evaluation detail older than the retention period. Result states and transitions are never deleted. */
export async function pruneEvaluations(db: Db, olderThan: Date): Promise<number> {
  const result = await db.deleteFrom("evaluation").where("created_at", "<", olderThan).executeTakeFirst();
  return Number(result.numDeletedRows);
}

/** The effective status of a pair at a past moment, reconstructed from the transition log. */
export async function statusAt(db: Db, repositoryId: number, recipeId: string, at: Date): Promise<string | undefined> {
  const row = await db
    .selectFrom("result_transition")
    .select("to_status")
    .where("repository_id", "=", repositoryId)
    .where("recipe_id", "=", recipeId)
    .where("at", "<=", at)
    .orderBy("at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.to_status;
}
