/**
 * Previews: a recipe from a ref of the control repo, tried across the repositories. Beginning
 * one runs code from a branch nobody may have reviewed — in the sandbox every recipe runs in —
 * and so has a permission of its own.
 */
import { audit, createPreview, createRun, type Db, getPreview, type PreviewRow, updatePreview } from "@lanterna-rubra/store";
import { sql } from "kysely";

import { actorOf, ApiError, decodeCursor, ofRepository, paged, type Route, route } from "./route.ts";
import * as s from "./schemas.ts";

const iso = (value: Date | null) => value?.toISOString() ?? null;

type WithRun = PreviewRow & { run_status: string | null; run_error: string | null };

/** A preview is as far as its run is: a run that failed for a reason of its own took the preview with it. */
function toPreview(row: WithRun) {
  const status =
    row.status === "completed" || row.status === "failed"
      ? row.status
      : row.run_status === "failed"
        ? "failed"
        : row.run_status === "running"
          ? "running"
          : row.status;
  return {
    id: Number(row.id),
    recipeId: row.recipe_id,
    ref: row.ref,
    commit: row.commit,
    status,
    error: row.error ?? (status === "failed" ? row.run_error : null),
    requestedBy: row.requested_by,
    options: row.options,
    runId: row.run_id,
    createdAt: row.created_at.toISOString(),
    finishedAt: iso(row.finished_at),
    report: row.status === "completed" ? row.report : null,
  };
}

const withRun = (db: Db) =>
  db
    .selectFrom("preview")
    .leftJoin("run", "run.id", "preview.run_id")
    .selectAll("preview")
    .select(["run.status as run_status", "run.error as run_error"]);

async function previewOr404(db: Db, id: number): Promise<WithRun> {
  const row = await withRun(db).where("preview.id", "=", id).executeTakeFirst();
  if (!row) throw new ApiError(404, "not_found", `Preview ${id} does not exist`);
  return row as WithRun;
}

export const previewRoutes: Route[] = [
  route({
    method: "get",
    path: "/previews",
    summary: "Previews, newest first",
    tag: "Previews",
    permission: "results:read",
    resource: "preview",
    query: s.previewQuery,
    response: s.page(s.preview),
    async handler({ db, query }) {
      const before = decodeCursor<number>(query.cursor);
      let select = withRun(db)
        .orderBy("preview.id", "desc")
        .limit(query.limit + 1);
      if (before !== undefined) select = select.where("preview.id", "<", before);
      if (query.recipe !== undefined) select = select.where("preview.recipe_id", "=", query.recipe);
      return paged((await select.execute()) as WithRun[], query.limit, (row) => Number(row.id), toPreview);
    },
  }),

  route({
    method: "post",
    path: "/previews",
    summary: "Try a recipe from a ref of the control repo across the repositories, recording nothing",
    tag: "Previews",
    permission: "preview:run",
    resource: "installation",
    body: s.newPreviewBody,
    status: 202,
    response: s.preview,
    async handler({ db, subject, body }) {
      const actor = actorOf(subject);
      const id = await db.transaction().execute(async (tx) => {
        const created = await createPreview(tx, {
          recipeId: body.recipeId,
          ref: body.ref ?? "",
          requestedBy: actor,
          options: {
            ...(body.sample === undefined ? {} : { sample: body.sample }),
            ...(body.selector === undefined ? {} : { selector: body.selector }),
            ...(body.fixes > 0 ? { fixes: body.fixes } : {}),
          },
        });
        const run = await createRun(tx, {
          kind: "preview",
          trigger: "api",
          requestedBy: actor,
          params: { previewId: Number(created.id), recipeId: body.recipeId },
        });
        await updatePreview(tx, Number(created.id), { run_id: run.id });
        await audit(tx, {
          actor,
          action: "preview.begin",
          resourceType: "preview",
          resourceId: String(created.id),
          detail: { recipeId: body.recipeId, ref: body.ref ?? "", runId: run.id, ...created.options },
        });
        return Number(created.id);
      });
      return toPreview(await previewOr404(db, id));
    },
  }),

  route({
    method: "get",
    path: "/previews/{id}",
    summary: "One preview, and its report once it has finished",
    tag: "Previews",
    permission: "results:read",
    resource: "preview",
    params: s.idParam,
    response: s.preview,
    handler: async ({ db, params }) => toPreview(await previewOr404(db, params.id)),
  }),

  route({
    method: "get",
    path: "/previews/{id}/results",
    summary: "What a preview found, repository by repository, against what is stored now",
    tag: "Previews",
    permission: "results:read",
    resource: "preview",
    itemResource: ofRepository,
    params: s.idParam,
    query: s.previewResultQuery,
    response: s.page(s.previewResult),
    async handler({ db, params, query }) {
      const preview = await getPreview(db, params.id);
      if (!preview) throw new ApiError(404, "not_found", `Preview ${params.id} does not exist`);
      const after = decodeCursor<number>(query.cursor);
      const conditions = [sql`r.preview_id = ${params.id}`, sql`r.recipe_id = ${preview.recipe_id}`];
      if (after !== undefined) conditions.push(sql`r.repository_id > ${after}`);
      if (query.status !== undefined) conditions.push(sql`r.status in (${sql.join(query.status)})`);
      if (query.change === "newly_failing") conditions.push(sql`(r.status = 'fail' and r.previous_status is distinct from 'fail')`);
      if (query.change === "newly_passing") conditions.push(sql`(r.status = 'pass' and r.previous_status = 'fail')`);
      const rows = await sql<{
        repository_id: number;
        full_name: string | null;
        status: string;
        message: string | null;
        previous_status: string | null;
        fix_verified: boolean | null;
        fix_reason: string | null;
      }>`
        select r.repository_id, repository.full_name, r.status, r.message, r.previous_status, r.fix_verified, r.fix_reason
        from preview_result r left join repository on repository.id = r.repository_id
        where ${sql.join(conditions, sql` and `)}
        order by r.repository_id
        limit ${query.limit + 1}`.execute(db);
      return paged(
        rows.rows,
        query.limit,
        (row) => row.repository_id,
        (row) => ({
          repositoryId: row.repository_id,
          repository: row.full_name ?? `#${row.repository_id}`,
          status: row.status,
          message: row.message,
          storedStatus: row.previous_status,
          change:
            row.status === "fail" && row.previous_status !== "fail"
              ? ("newly_failing" as const)
              : row.status === "pass" && row.previous_status === "fail"
                ? ("newly_passing" as const)
                : row.previous_status === null
                  ? ("new" as const)
                  : ("same" as const),
          fixVerified: row.fix_verified,
          fixReason: row.fix_reason,
        }),
      );
    },
  }),
];
