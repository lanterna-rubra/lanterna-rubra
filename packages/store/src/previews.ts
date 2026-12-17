/**
 * Previews: a recipe from a ref of the control repo, evaluated across the repositories without
 * recording anything where results live. What a preview finds is kept here, with the preview
 * alone, and nothing that computes a status, a finding, a score or a snapshot ever reads it.
 */
import { type Selectable, sql } from "kysely";

import { chunks, type Db, json, type Querier } from "./db.ts";
import type { PreviewResultTable, PreviewTable } from "./schema.ts";

export type PreviewRow = Selectable<PreviewTable>;
export type PreviewResultRow = Selectable<PreviewResultTable>;

export interface NewPreview {
  recipeId: string;
  ref: string;
  requestedBy: string;
  options: PreviewRow["options"];
}

export async function createPreview(db: Querier, input: NewPreview): Promise<PreviewRow> {
  return db
    .insertInto("preview")
    .values({
      recipe_id: input.recipeId,
      ref: input.ref,
      requested_by: input.requestedBy,
      options: json(input.options),
      status: "pending",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function getPreview(db: Querier, id: number): Promise<PreviewRow | undefined> {
  return db.selectFrom("preview").selectAll().where("id", "=", id).executeTakeFirst();
}

export async function updatePreview(
  db: Querier,
  id: number,
  fields: Partial<Pick<PreviewRow, "run_id" | "commit" | "catalog_version_id" | "status" | "error" | "finished_at">> & {
    report?: Record<string, unknown>;
  },
): Promise<void> {
  const { report, ...rest } = fields;
  await db
    .updateTable("preview")
    .set({ ...rest, ...(report === undefined ? {} : { report: json(report) }) })
    .where("id", "=", id)
    .execute();
}

export interface PreviewWrite {
  recipeId: string;
  status: string;
  message?: string | null;
}

/**
 * Keep what a preview job found in one repository, with what is stored for each pair now. Read
 * here, in the same transaction, so that "would newly fail" is said against one moment.
 */
export async function writePreviewResults(
  tx: Querier,
  input: { previewId: number; repositoryId: number; results: readonly PreviewWrite[] },
): Promise<void> {
  if (input.results.length === 0) return;
  const stored = new Map(
    (
      await tx
        .selectFrom("result_state")
        .select(["recipe_id", "raw_status"])
        .where("repository_id", "=", input.repositoryId)
        .where(
          "recipe_id",
          "in",
          input.results.map((result) => result.recipeId),
        )
        .execute()
    ).map((row) => [row.recipe_id, row.raw_status]),
  );
  for (const batch of chunks(input.results, 500)) {
    await tx
      .insertInto("preview_result")
      .values(
        batch.map((result) => ({
          preview_id: input.previewId,
          repository_id: input.repositoryId,
          recipe_id: result.recipeId,
          status: result.status,
          message: result.message ?? null,
          previous_status: stored.get(result.recipeId) ?? null,
        })),
      )
      .onConflict((conflict) =>
        conflict.columns(["preview_id", "repository_id", "recipe_id"]).doUpdateSet((eb) => ({
          status: eb.ref("excluded.status"),
          message: eb.ref("excluded.message"),
          previous_status: eb.ref("excluded.previous_status"),
        })),
      )
      .execute();
  }
}

export interface PreviewCounts {
  byStatus: Record<string, number>;
  /** Fails here, and what is stored does not fail — or nothing is stored. */
  newlyFailing: number;
  /** Passes here, and what is stored fails. */
  newlyPassing: number;
  /** Nothing is stored for the pair: the recipe is new there. */
  notEvaluatedBefore: number;
  fixes: { tried: number; verified: number };
}

/** What a preview found for its recipe, counted. */
export async function previewCounts(db: Querier, previewId: number, recipeId: string): Promise<PreviewCounts> {
  const rows = await sql<{
    status: string;
    count: number;
    newly_failing: number;
    newly_passing: number;
    fresh: number;
    tried: number;
    verified: number;
  }>`
    select status, count(*)::int as count,
      count(*) filter (where status = 'fail' and previous_status is distinct from 'fail')::int as newly_failing,
      count(*) filter (where status = 'pass' and previous_status = 'fail')::int as newly_passing,
      count(*) filter (where previous_status is null)::int as fresh,
      count(*) filter (where fix_verified is not null)::int as tried,
      count(*) filter (where fix_verified)::int as verified
    from preview_result where preview_id = ${previewId} and recipe_id = ${recipeId} group by status`.execute(db);
  const out: PreviewCounts = { byStatus: {}, newlyFailing: 0, newlyPassing: 0, notEvaluatedBefore: 0, fixes: { tried: 0, verified: 0 } };
  for (const row of rows.rows) {
    out.byStatus[row.status] = row.count;
    out.newlyFailing += row.newly_failing;
    out.newlyPassing += row.newly_passing;
    out.notEvaluatedBefore += row.fresh;
    out.fixes.tried += row.tried;
    out.fixes.verified += row.verified;
  }
  return out;
}

/** Record whether the recipe's fix verified in a repository of a preview. */
export async function setPreviewFix(
  db: Querier,
  previewId: number,
  repositoryId: number,
  recipeId: string,
  verified: boolean,
  reason: string | null,
): Promise<void> {
  await db
    .updateTable("preview_result")
    .set({ fix_verified: verified, fix_reason: reason })
    .where("preview_id", "=", previewId)
    .where("repository_id", "=", repositoryId)
    .where("recipe_id", "=", recipeId)
    .execute();
}

/** Delete previews older than the retention period, with what they found. */
export async function prunePreviews(db: Db, olderThan: Date): Promise<number> {
  const result = await db.deleteFrom("preview").where("created_at", "<", olderThan).executeTakeFirst();
  return Number(result.numDeletedRows);
}
