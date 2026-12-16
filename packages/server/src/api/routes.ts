import type { Subject } from "@lanterna-rubra/core";
import {
  activeCatalogVersionId,
  audit,
  createRun,
  type Db,
  getRun,
  inventoryCounts,
  leaseHolder,
  type RunRow,
} from "@lanterna-rubra/store";
import { type Selectable, sql } from "kysely";
import type { z } from "zod";

import { SCHEDULER_LEASE } from "../scheduler.ts";
import { ENGINE_VERSION } from "../version.ts";
import * as s from "./schemas.ts";

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503,
    readonly code: z.infer<typeof s.errorBody>["error"]["code"],
    message: string,
    readonly details?: Array<{ path: string; message: string }>,
  ) {
    super(message);
  }
}

export interface HandlerContext<P, Q, B> {
  db: Db;
  subject: Subject;
  params: P;
  query: Q;
  body: B;
}

export interface Route<P = unknown, Q = unknown, B = unknown> {
  method: "get" | "post";
  /** Below `/api/v1`, with `{name}` for path parameters. */
  path: string;
  summary: string;
  tag: string;
  /** What `AccessPolicy.can` is asked. */
  action: string;
  resource: string;
  params?: z.ZodType<P>;
  query?: z.ZodType<Q>;
  body?: z.ZodType<B>;
  status?: 200 | 202;
  response: z.ZodType;
  handler(context: HandlerContext<P, Q, B>): Promise<unknown>;
}

function route<P, Q, B>(definition: Route<P, Q, B>): Route {
  return definition as unknown as Route;
}

const encodeCursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function decodeCursor<T>(cursor: string | undefined): T | undefined {
  if (cursor === undefined) return undefined;
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as T;
  } catch {
    throw new ApiError(400, "invalid_request", "The cursor is not one this API issued", [
      { path: "cursor", message: "not a valid cursor" },
    ]);
  }
}

/** Cut a result of `limit + 1` rows into a page and the cursor of the next one. */
function paged<Row, Item>(
  rows: Row[],
  limit: number,
  cursorOf: (row: Row) => unknown,
  map: (row: Row) => Item,
): { items: Item[]; nextCursor: string | null } {
  const more = rows.length > limit;
  const kept = more ? rows.slice(0, limit) : rows;
  return { items: kept.map(map), nextCursor: more ? encodeCursor(cursorOf(kept.at(-1) as Row)) : null };
}

type Row<T extends keyof import("@lanterna-rubra/store").Database> = Selectable<import("@lanterna-rubra/store").Database[T]>;

const toRepository = (row: Row<"repository">) => ({
  id: row.id,
  connectionId: row.connection_id,
  name: row.name,
  fullName: row.full_name,
  url: row.url,
  defaultBranch: row.default_branch,
  headSha: row.head_sha,
  visibility: row.visibility,
  archived: row.archived,
  disabled: row.disabled,
  empty: row.empty,
  fork: row.fork,
  topics: row.topics,
  languages: row.languages,
  attributes: row.attributes,
  inScope: row.in_scope,
  excludedReason: row.excluded_reason,
  pushedAt: row.pushed_at,
  firstSeenAt: row.first_seen_at,
  lastSeenAt: row.last_seen_at,
  deletedAt: row.deleted_at,
});

const toResult = (row: Row<"result_state"> & { full_name: string }) => ({
  repositoryId: row.repository_id,
  repository: row.full_name,
  recipeId: row.recipe_id,
  status: row.effective_status,
  rawStatus: row.raw_status,
  since: row.since,
  evaluatedAt: row.evaluated_at,
  headSha: row.head_sha,
  recipeDigest: row.recipe_digest,
  runId: row.run_id,
  fingerprint: row.fingerprint,
  message: row.message,
  evidence: row.evidence,
  evidenceTruncated: row.evidence_truncated,
  blockedBy: row.blocked_by,
  error: row.error,
});

export const toRun = (row: RunRow) => ({
  id: row.id,
  kind: row.kind,
  status: row.status,
  trigger: row.trigger,
  requestedBy: row.requested_by,
  params: row.params,
  catalogVersionId: row.catalog_version_id,
  stage: row.stage,
  stages: row.stages,
  health: row.health,
  error: row.error,
  scheduledFor: row.scheduled_for,
  createdAt: row.created_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});

async function statusCounts(db: Db, column: "repository_id" | "recipe_id", value: number | string): Promise<Record<string, number>> {
  const rows = await db
    .selectFrom("result_state")
    .select(["effective_status", (eb) => eb.fn.countAll<number>().as("count")])
    .where(column, "=", value)
    .groupBy("effective_status")
    .execute();
  return Object.fromEntries(rows.map((row) => [row.effective_status, Number(row.count)]));
}

async function repositoryOr404(db: Db, id: number): Promise<Row<"repository">> {
  const row = await db.selectFrom("repository").selectAll().where("id", "=", id).executeTakeFirst();
  if (!row) throw new ApiError(404, "not_found", `Repository ${id} does not exist`);
  return row;
}

async function recipeRows(db: Db, id?: string) {
  const active = await activeCatalogVersionId(db);
  let query = db
    .selectFrom("recipe")
    .leftJoin("catalog_recipe", (join) =>
      join.onRef("catalog_recipe.recipe_id", "=", "recipe.id").on("catalog_recipe.catalog_version_id", "=", active ?? -1),
    )
    .leftJoin("recipe_version", "recipe_version.digest", "catalog_recipe.digest")
    .select([
      "recipe.id",
      "recipe.title",
      "recipe.severity",
      "recipe.category",
      "recipe.first_seen_at",
      "recipe_version.kind",
      "recipe_version.origin",
      "recipe_version.file",
      "recipe_version.digest",
      "recipe_version.manifest",
    ])
    .orderBy("recipe.id");
  if (id !== undefined) query = query.where("recipe.id", "=", id);
  return (await query.execute()).map((row) => {
    let manifest: z.infer<typeof s.recipe>["manifest"] = null;
    if (row.manifest) {
      const { id: _id, title: _title, severity: _severity, category: _category, ...rest } = row.manifest;
      manifest = rest;
    }
    return {
      id: row.id,
      title: row.title,
      severity: row.severity,
      category: row.category,
      active: row.digest !== null,
      kind: row.kind,
      origin: row.origin,
      file: row.file,
      digest: row.digest,
      manifest,
      firstSeenAt: row.first_seen_at,
    };
  });
}

async function startRun(db: Db, subject: Subject, run: Parameters<typeof createRun>[1], resource: { type: string; id?: string }) {
  return db.transaction().execute(async (tx) => {
    const created = await createRun(tx, { ...run, requestedBy: subject.id });
    await audit(tx, {
      actor: subject.id,
      action: `run.${run.kind}`,
      resourceType: resource.type,
      ...(resource.id === undefined ? {} : { resourceId: resource.id }),
      detail: { runId: created.id },
    });
    return toRun(created);
  });
}

type Paging = { limit: number; cursor?: string | undefined };

export const routes: Route[] = [
  route({
    method: "get",
    path: "/status",
    summary: "What the installation is doing right now",
    tag: "Operations",
    action: "status.read",
    resource: "installation",
    response: s.serverStatus,
    async handler({ db }) {
      const current = await db
        .selectFrom("run")
        .selectAll()
        .where("status", "in", ["pending", "running"])
        .orderBy("id")
        .limit(1)
        .executeTakeFirst();
      const last = await db
        .selectFrom("run")
        .selectAll()
        .where("status", "in", ["completed", "failed"])
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();
      const queue = await db
        .selectFrom("job")
        .select(["status", (eb) => eb.fn.countAll<number>().as("count")])
        .where("status", "in", ["queued", "active"])
        .groupBy("status")
        .execute();
      const workers = await db
        .selectFrom("worker")
        .selectAll()
        .where("last_seen_at", ">", new Date(Date.now() - 120_000))
        .orderBy("id")
        .execute();
      const count = (name: string) => Number(queue.find((row) => row.status === name)?.count ?? 0);
      return {
        version: ENGINE_VERSION,
        activeCatalogVersionId: (await activeCatalogVersionId(db)) ?? null,
        scheduler: { leader: (await leaseHolder(db, SCHEDULER_LEASE)) ?? null },
        workers: workers.map((worker) => ({
          id: worker.id,
          hostname: worker.hostname,
          version: worker.version,
          isolation: worker.isolation,
          concurrency: worker.concurrency,
          activeJobs: worker.active_jobs,
          lastSeenAt: worker.last_seen_at,
        })),
        queue: { queued: count("queued"), active: count("active") },
        repositories: await inventoryCounts(db),
        currentRun: current ? toRun(current) : null,
        lastFinishedRun: last ? toRun(last) : null,
      };
    },
  }),

  route({
    method: "get",
    path: "/connections",
    summary: "Connections to source-control organizations",
    tag: "Inventory",
    action: "connection.list",
    resource: "connection",
    response: s.page(s.connection),
    async handler({ db }) {
      const rows = await db.selectFrom("connection").selectAll().orderBy("id").execute();
      return {
        items: rows.map((row) => ({
          id: row.id,
          provider: row.provider,
          organization: row.organization,
          apiUrl: row.api_url,
          lastSyncedAt: row.last_synced_at,
          lastSyncError: row.last_sync_error,
          directorySyncedAt: row.directory_synced_at,
          rateLimits: row.rate_limits,
          pausedUntil: row.paused_until !== null && row.paused_until > new Date() ? row.paused_until : null,
          removed: row.removed_at !== null,
        })),
        nextCursor: null,
      };
    },
  }),

  route({
    method: "get",
    path: "/repositories",
    summary: "Repositories in the inventory, in and out of scope",
    tag: "Inventory",
    action: "repository.list",
    resource: "repository",
    query: s.repositoryQuery,
    response: s.page(s.repository),
    async handler({ db, query }) {
      const after = decodeCursor<number>(query.cursor);
      let select = db
        .selectFrom("repository")
        .selectAll()
        .orderBy("id")
        .limit(query.limit + 1);
      if (after !== undefined) select = select.where("id", ">", after);
      if (query.connection !== undefined) select = select.where("connection_id", "=", query.connection);
      if (query.inScope !== undefined) select = select.where("in_scope", "=", query.inScope === "true");
      if (query.q !== undefined) select = select.where(sql<boolean>`position(lower(${query.q}) in lower(full_name)) > 0`);
      for (const topic of query.topic ?? []) select = select.where(sql<boolean>`topics ? ${topic}`);
      for (const filter of query.attribute ?? []) {
        const separator = filter.indexOf(":");
        if (separator <= 0)
          throw new ApiError(400, "invalid_request", "An attribute filter is written name:value", [
            { path: "attribute", message: `"${filter}" is not name:value` },
          ]);
        const name = filter.slice(0, separator);
        const value = filter.slice(separator + 1);
        // A scalar attribute must equal the value; a list attribute must contain it.
        select = select.where(
          sql<boolean>`(attributes ->> ${name} = ${value} or (jsonb_typeof(attributes -> ${name}) = 'array' and attributes -> ${name} ? ${value}))`,
        );
      }
      return paged(await select.execute(), query.limit, (row) => row.id, toRepository);
    },
  }),

  route({
    method: "get",
    path: "/repositories/{id}",
    summary: "One repository, with its settings snapshot and a summary of its results",
    tag: "Inventory",
    action: "repository.read",
    resource: "repository",
    params: s.idParam,
    response: s.repositoryDetail,
    async handler({ db, params }) {
      const row = await repositoryOr404(db, params.id);
      return { ...toRepository(row), settings: row.settings, results: await statusCounts(db, "repository_id", row.id) };
    },
  }),

  route({
    method: "get",
    path: "/repositories/{id}/results",
    summary: "Current results of a repository, one per recipe",
    tag: "Results",
    action: "result.list",
    resource: "repository",
    params: s.idParam,
    query: s.resultQuery,
    response: s.page(s.result),
    async handler({ db, params, query }) {
      const repository = await repositoryOr404(db, params.id);
      const after = decodeCursor<string>(query.cursor);
      let select = db
        .selectFrom("result_state")
        .selectAll()
        .where("repository_id", "=", repository.id)
        .orderBy("recipe_id")
        .limit(query.limit + 1);
      if (after !== undefined) select = select.where("recipe_id", ">", after);
      if (query.status !== undefined) select = select.where("effective_status", "in", query.status);
      return paged(
        await select.execute(),
        query.limit,
        (row) => row.recipe_id,
        (row) => toResult({ ...row, full_name: repository.full_name }),
      );
    },
  }),

  route({
    method: "get",
    path: "/repositories/{id}/results/{recipeId}/history",
    summary: "Every change of status of one recipe on one repository, newest first",
    tag: "Results",
    action: "result.history",
    resource: "repository",
    params: s.idParam.extend({ recipeId: s.recipeIdParam.shape.id }),
    query: s.pageQuery,
    response: s.page(s.transition),
    async handler({ db, params, query }) {
      await repositoryOr404(db, params.id);
      const before = decodeCursor<number>(query.cursor);
      let select = db
        .selectFrom("result_transition")
        .selectAll()
        .where("repository_id", "=", params.id)
        .where("recipe_id", "=", params.recipeId)
        .orderBy("id", "desc")
        .limit(query.limit + 1);
      if (before !== undefined) select = select.where("id", "<", before);
      return paged(
        await select.execute(),
        query.limit,
        (row) => row.id,
        (row) => ({
          id: row.id,
          from: row.from_status,
          to: row.to_status,
          at: row.at,
          runId: row.run_id,
          headSha: row.head_sha,
          recipeDigest: row.recipe_digest,
        }),
      );
    },
  }),

  route({
    method: "post",
    path: "/repositories/{id}/rescan",
    summary: "Evaluate every recipe on one repository again, ignoring fingerprints",
    tag: "Operations",
    action: "run.create",
    resource: "repository",
    params: s.idParam,
    status: 202,
    response: s.run,
    async handler({ db, subject, params }) {
      const repository = await repositoryOr404(db, params.id);
      if (repository.deleted_at !== null)
        throw new ApiError(409, "conflict", `Repository ${repository.full_name} no longer exists at the provider`);
      return startRun(
        db,
        subject,
        { kind: "rescan", trigger: "api", params: { repositoryId: repository.id } },
        { type: "repository", id: String(repository.id) },
      );
    },
  }),

  route({
    method: "get",
    path: "/recipes",
    summary: "Recipes, with their manifest in the active catalog version",
    tag: "Catalog",
    action: "recipe.list",
    resource: "recipe",
    response: s.page(s.recipe),
    handler: async ({ db }) => ({ items: await recipeRows(db), nextCursor: null }),
  }),

  route({
    method: "get",
    path: "/recipes/{id}",
    summary: "One recipe, with a summary of its results",
    tag: "Catalog",
    action: "recipe.read",
    resource: "recipe",
    params: s.recipeIdParam,
    response: s.recipeDetail,
    async handler({ db, params }) {
      const [row] = await recipeRows(db, params.id);
      if (!row) throw new ApiError(404, "not_found", `Recipe "${params.id}" does not exist`);
      return { ...row, results: await statusCounts(db, "recipe_id", row.id) };
    },
  }),

  route({
    method: "get",
    path: "/recipes/{id}/results",
    summary: "Current results of a recipe, one per repository",
    tag: "Results",
    action: "result.list",
    resource: "recipe",
    params: s.recipeIdParam,
    query: s.resultQuery,
    response: s.page(s.result),
    async handler({ db, params, query }) {
      const after = decodeCursor<number>(query.cursor);
      let select = db
        .selectFrom("result_state")
        .innerJoin("repository", "repository.id", "result_state.repository_id")
        .selectAll("result_state")
        .select("repository.full_name")
        .where("result_state.recipe_id", "=", params.id)
        .where("repository.in_scope", "=", true)
        .orderBy("result_state.repository_id")
        .limit(query.limit + 1);
      if (after !== undefined) select = select.where("result_state.repository_id", ">", after);
      if (query.status !== undefined) select = select.where("result_state.effective_status", "in", query.status);
      return paged(await select.execute(), query.limit, (row) => row.repository_id, toResult);
    },
  }),

  route({
    method: "post",
    path: "/recipes/{id}/run",
    summary: "Evaluate one recipe, and what depends on it, on every repository",
    tag: "Operations",
    action: "run.create",
    resource: "recipe",
    params: s.recipeIdParam,
    status: 202,
    response: s.run,
    async handler({ db, subject, params }) {
      const [row] = await recipeRows(db, params.id);
      if (!row) throw new ApiError(404, "not_found", `Recipe "${params.id}" does not exist`);
      if (!row.active) throw new ApiError(409, "conflict", `Recipe "${params.id}" is not part of the active catalog version`);
      return startRun(db, subject, { kind: "recipe", trigger: "api", params: { recipeId: row.id } }, { type: "recipe", id: row.id });
    },
  }),

  route({
    method: "get",
    path: "/catalog-versions",
    summary: "Catalog versions, newest first",
    tag: "Catalog",
    action: "catalog.list",
    resource: "catalog",
    query: s.pageQuery,
    response: s.page(s.catalogVersion),
    async handler({ db, query }) {
      const before = decodeCursor<number>(query.cursor);
      const active = await activeCatalogVersionId(db);
      let select = db
        .selectFrom("catalog_version")
        .select(["id", "control_commit", "digest", "engine_version", "created_at", "issues"])
        .select((eb) =>
          eb
            .selectFrom("catalog_recipe")
            .select((count) => count.fn.countAll<number>().as("n"))
            .whereRef("catalog_recipe.catalog_version_id", "=", "catalog_version.id")
            .as("recipes"),
        )
        .orderBy("id", "desc")
        .limit(query.limit + 1);
      if (before !== undefined) select = select.where("id", "<", before);
      return paged(
        await select.execute(),
        query.limit,
        (row) => row.id,
        (row) => ({
          id: row.id,
          controlCommit: row.control_commit,
          digest: row.digest,
          engineVersion: row.engine_version,
          createdAt: row.created_at,
          active: row.id === active,
          recipes: Number(row.recipes ?? 0),
          issues: row.issues,
        }),
      );
    },
  }),

  route({
    method: "get",
    path: "/catalog-versions/{id}",
    summary: "One catalog version: its configuration and the digest of every recipe",
    tag: "Catalog",
    action: "catalog.read",
    resource: "catalog",
    params: s.idParam,
    response: s.catalogVersionDetail,
    async handler({ db, params }) {
      const row = await db.selectFrom("catalog_version").selectAll().where("id", "=", params.id).executeTakeFirst();
      if (!row) throw new ApiError(404, "not_found", `Catalog version ${params.id} does not exist`);
      const recipes = await db
        .selectFrom("catalog_recipe")
        .innerJoin("recipe_version", "recipe_version.digest", "catalog_recipe.digest")
        .select([
          "recipe_version.recipe_id",
          "recipe_version.digest",
          "recipe_version.version",
          "recipe_version.kind",
          "recipe_version.origin",
        ])
        .where("catalog_recipe.catalog_version_id", "=", row.id)
        .orderBy("recipe_version.recipe_id")
        .execute();
      return {
        id: row.id,
        controlCommit: row.control_commit,
        digest: row.digest,
        engineVersion: row.engine_version,
        createdAt: row.created_at,
        active: row.id === (await activeCatalogVersionId(db)),
        recipes: recipes.length,
        issues: row.issues,
        config: row.config,
        recipeDigests: recipes.map((recipe) => ({
          id: recipe.recipe_id,
          digest: recipe.digest,
          version: recipe.version,
          kind: recipe.kind,
          origin: recipe.origin,
        })),
      };
    },
  }),

  route({
    method: "get",
    path: "/runs",
    summary: "Runs, newest first",
    tag: "Operations",
    action: "run.list",
    resource: "run",
    query: s.runQuery,
    response: s.page(s.run),
    async handler({ db, query }) {
      const before = decodeCursor<number>(query.cursor);
      let select = db
        .selectFrom("run")
        .selectAll()
        .orderBy("id", "desc")
        .limit(query.limit + 1);
      if (before !== undefined) select = select.where("id", "<", before);
      if (query.status !== undefined) select = select.where("status", "in", query.status);
      if (query.kind !== undefined) select = select.where("kind", "in", query.kind);
      return paged(await select.execute(), query.limit, (row) => row.id, toRun);
    },
  }),

  route({
    method: "post",
    path: "/runs",
    summary: "Start a run. It waits behind a run that is in progress",
    tag: "Operations",
    action: "run.create",
    resource: "run",
    body: s.createRunBody,
    status: 202,
    response: s.run,
    handler: ({ db, subject, body }) => startRun(db, subject, { kind: body.kind, trigger: "api" }, { type: "run" }),
  }),

  route({
    method: "get",
    path: "/runs/{id}",
    summary: "One run: its stages and its health",
    tag: "Operations",
    action: "run.read",
    resource: "run",
    params: s.idParam,
    response: s.run,
    async handler({ db, params }) {
      const row = await getRun(db, params.id);
      if (!row) throw new ApiError(404, "not_found", `Run ${params.id} does not exist`);
      return toRun(row);
    },
  }),

  route({
    method: "get",
    path: "/evaluations",
    summary: "Evaluation records kept for debugging: duration, logs and errors, newest first",
    tag: "Results",
    action: "evaluation.list",
    resource: "evaluation",
    query: s.evaluationQuery,
    response: s.page(s.evaluation),
    async handler({ db, query }) {
      const before = decodeCursor<number>(query.cursor);
      let select = db
        .selectFrom("evaluation")
        .selectAll()
        .orderBy("id", "desc")
        .limit(query.limit + 1);
      if (before !== undefined) select = select.where("id", "<", before);
      if (query.runId !== undefined) select = select.where("run_id", "=", query.runId);
      if (query.repositoryId !== undefined) select = select.where("repository_id", "=", query.repositoryId);
      if (query.recipeId !== undefined) select = select.where("recipe_id", "=", query.recipeId);
      if (query.status !== undefined) select = select.where("status", "in", query.status);
      if (query.inconsistent !== undefined) select = select.where("inconsistent", "=", query.inconsistent === "true");
      return paged(
        await select.execute(),
        query.limit,
        (row) => row.id,
        (row) => ({
          id: row.id,
          runId: row.run_id,
          jobId: row.job_id,
          repositoryId: row.repository_id,
          recipeId: row.recipe_id,
          status: row.status,
          fingerprint: row.fingerprint,
          headSha: row.head_sha,
          recipeDigest: row.recipe_digest,
          durationMs: row.duration_ms,
          message: row.message,
          error: row.error,
          logs: row.logs,
          inconsistent: row.inconsistent,
          createdAt: row.created_at,
        }),
      );
    },
  }),

  route({
    method: "get",
    path: "/audit-log",
    summary: "Who asked the installation to do what, newest first",
    tag: "Operations",
    action: "audit.list",
    resource: "audit",
    query: s.pageQuery,
    response: s.page(s.auditEntry),
    async handler({ db, query }: HandlerContext<unknown, Paging, unknown>) {
      const before = decodeCursor<number>(query.cursor);
      let select = db
        .selectFrom("audit_log")
        .selectAll()
        .orderBy("id", "desc")
        .limit(query.limit + 1);
      if (before !== undefined) select = select.where("id", "<", before);
      return paged(
        await select.execute(),
        query.limit,
        (row) => row.id,
        (row) => ({
          id: row.id,
          at: row.at,
          actor: row.actor,
          action: row.action,
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          detail: row.detail,
        }),
      );
    },
  }),
];
