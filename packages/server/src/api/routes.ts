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
import { type Expression, type Selectable, sql, type SqlBool } from "kysely";
import type { z } from "zod";

import { SCHEDULER_LEASE } from "../run/scheduler.ts";
import { ENGINE_VERSION } from "../version.ts";
import { badgeRoutes } from "./badge.ts";
import {
  actorOf,
  ApiError,
  attributeConditions,
  decodeCursor,
  type HandlerContext,
  ofRepository,
  paged,
  type Route,
  route,
} from "./route.ts";
import { campaignRoutes } from "./routes-campaigns.ts";
import { fixRoutes, remediationStanding } from "./routes-fixes.ts";
import { governanceRoutes, repositoryOr404, scoreColumns, toScore } from "./routes-governance.ts";
import type { ScoreColumns } from "./routes-governance.ts";
import { previewRoutes } from "./routes-previews.ts";
import { tokenRoutes } from "./routes-tokens.ts";
import * as s from "./schemas.ts";

type Row<T extends keyof import("@lanterna-rubra/store").Database> = Selectable<import("@lanterna-rubra/store").Database[T]>;

const toRepository = (row: Row<"repository"> & Partial<ScoreColumns>) => ({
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
  owners: row.owners,
  score: toScore(row),
});

const toResult = (row: Row<"result_state"> & { full_name: string }) => ({
  repositoryId: row.repository_id,
  repository: row.full_name,
  recipeId: row.recipe_id,
  status: row.effective_status,
  rawStatus: row.raw_status,
  enforcement: row.enforcement,
  weight: row.weight,
  policy: row.policy,
  exemptionId: row.exemption_id,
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
      "catalog_recipe.origin as catalog_origin",
      "catalog_recipe.package",
      "catalog_recipe.package_version",
    ])
    .orderBy("recipe.id");
  if (id !== undefined) query = query.where("recipe.id", "=", id);
  // What the latest snapshot says of each recipe: one indexed read, whatever the size of the estate.
  const latest = new Map(
    (
      await db
        .selectFrom("recipe_daily")
        .select(["recipe_id", "day", "compliance", "enforced", "advisory"])
        .where("day", "=", (eb) => eb.selectFrom("recipe_daily").select((inner) => inner.fn.max("day").as("day")))
        .execute()
    ).map((row) => [row.recipe_id, row]),
  );
  const none = { pass: 0, fail: 0, not_applicable: 0, blocked: 0, exempt: 0, error: 0 };
  return (await query.execute()).map((row) => {
    const snapshot = latest.get(row.id);
    let manifest: z.infer<typeof s.recipe>["manifest"] = null;
    if (row.manifest) {
      const { id: _id, title: _title, severity: _severity, category: _category, ...rest } = row.manifest;
      manifest = { ...rest, secrets: rest.secrets ?? [] };
    }
    return {
      id: row.id,
      title: row.title,
      severity: row.severity,
      category: row.category,
      active: row.digest !== null,
      kind: row.kind,
      // What the active catalog version says; for a version stored before it said, what the digest was first stored as.
      origin: row.catalog_origin ?? row.origin,
      package: row.package !== null && row.package_version !== null ? { name: row.package, version: row.package_version } : null,
      file: row.file,
      digest: row.digest,
      manifest,
      firstSeenAt: row.first_seen_at,
      latest: snapshot
        ? {
            day: snapshot.day,
            compliance: snapshot.compliance,
            enforced: { ...none, ...snapshot.enforced },
            advisory: { ...none, ...snapshot.advisory },
          }
        : null,
    };
  });
}

async function startRun(db: Db, subject: Subject, run: Parameters<typeof createRun>[1], resource: { type: string; id?: string }) {
  return db.transaction().execute(async (tx) => {
    const created = await createRun(tx, { ...run, requestedBy: actorOf(subject) });
    await audit(tx, {
      actor: actorOf(subject),
      action: `run.${run.kind}`,
      resourceType: resource.type,
      ...(resource.id === undefined ? {} : { resourceId: resource.id }),
      detail: { runId: created.id },
    });
    return toRun(created);
  });
}

type Paging = { limit: number; cursor?: string | undefined };

/** The filters every list of results takes: by what was found, and by what the policies make of it. */
function resultFilters<Q extends { where(expression: Expression<SqlBool>): Q }>(select: Q, query: z.infer<typeof s.resultQuery>): Q {
  let out = select;
  const among = (column: string, values: readonly string[]) => sql<SqlBool>`${sql.ref(column)} in (${sql.join(values)})`;
  if (query.status !== undefined) out = out.where(among("result_state.effective_status", query.status));
  if (query.rawStatus !== undefined) out = out.where(among("result_state.raw_status", query.rawStatus));
  if (query.enforcement !== undefined) {
    const named = query.enforcement.filter((value) => value !== "none");
    const none = query.enforcement.includes("none");
    out = out.where(
      named.length === 0
        ? sql<SqlBool>`result_state.enforcement is null`
        : none
          ? sql<SqlBool>`(result_state.enforcement is null or ${among("result_state.enforcement", named)})`
          : among("result_state.enforcement", named),
    );
  }
  if (query.policy !== undefined) out = out.where(sql<SqlBool>`result_state.policy = ${query.policy}`);
  if (query.exemption !== undefined) out = out.where(sql<SqlBool>`result_state.exemption_id = ${query.exemption}`);
  return out;
}

export const routes: Route[] = [
  route({
    method: "get",
    path: "/status",
    summary: "What the installation is doing right now",
    tag: "Operations",
    permission: "status:read",
    resource: "installation",
    // What the installation is doing is everyone's to see; which repository a rescan is of is not.
    async redact(result: Record<"currentRun" | "lastFinishedRun", { params: { repositoryId?: number } } | null>, allowed) {
      const out = { ...result };
      for (const field of ["currentRun", "lastFinishedRun"] as const) {
        const run = out[field];
        const id = run?.params.repositoryId;
        if (run && id !== undefined && !(await allowed({ type: "repository", id: String(id) }))) {
          const { repositoryId: _hidden, ...params } = run.params;
          out[field] = { ...run, params };
        }
      }
      return out;
    },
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
        // A preview is somebody trying a branch: how it went says nothing of the installation's nights.
        .where("kind", "<>", "preview")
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
        remediation: await remediationStanding(db),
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
    permission: "inventory:read",
    resource: "connection",
    response: s.page(s.connection),
    async handler({ db }) {
      const rows = await db.selectFrom("connection").selectAll().orderBy("id").execute();
      return {
        items: rows.map((row) => ({
          id: row.id,
          provider: row.provider,
          organization: row.organization,
          project: row.project,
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
    permission: "inventory:read",
    resource: "repository",
    itemResource: (item: { id: number }) => ({ type: "repository", id: String(item.id) }),
    query: s.repositoryQuery,
    response: s.page(s.repository),
    async handler({ db, query }) {
      const after = decodeCursor<[number | null, number]>(query.cursor);
      let select = db
        .selectFrom("repository")
        .leftJoin("repository_score", "repository_score.repository_id", "repository.id")
        .selectAll("repository")
        .select(scoreColumns)
        .limit(query.limit + 1);
      // By id, or ranked by score. A repository without a score comes last either way.
      const ranked = query.sort !== "id";
      if (query.sort === "score") select = select.orderBy(sql`repository_score.score asc nulls last`);
      if (query.sort === "-score") select = select.orderBy(sql`repository_score.score desc nulls last`);
      select = select.orderBy("repository.id");
      if (after !== undefined) {
        const [score, id] = after;
        if (!ranked) select = select.where("repository.id", ">", id);
        else if (score === null) select = select.where(sql<boolean>`repository_score.score is null and repository.id > ${id}`);
        else if (query.sort === "score")
          select = select.where(
            sql<boolean>`(repository_score.score > ${score} or (repository_score.score = ${score} and repository.id > ${id}) or repository_score.score is null)`,
          );
        else
          select = select.where(
            sql<boolean>`(repository_score.score < ${score} or (repository_score.score = ${score} and repository.id > ${id}) or repository_score.score is null)`,
          );
      }
      if (query.connection !== undefined) select = select.where("repository.connection_id", "=", query.connection);
      if (query.inScope !== undefined) select = select.where("repository.in_scope", "=", query.inScope === "true");
      if (query.visibility !== undefined) select = select.where("repository.visibility", "=", query.visibility);
      if (query.grade !== undefined) select = select.where("repository_score.grade", "in", query.grade);
      if (query.policy !== undefined) select = select.where(sql<boolean>`repository_score.policies ? ${query.policy}`);
      if (query.q !== undefined) select = select.where(sql<boolean>`position(lower(${query.q}) in lower(repository.full_name)) > 0`);
      for (const topic of query.topic ?? []) select = select.where(sql<boolean>`repository.topics ? ${topic}`);
      for (const condition of attributeConditions(query.attribute)) select = select.where(condition);
      return paged(await select.execute(), query.limit, (row) => [ranked ? row.score : null, row.id], toRepository);
    },
  }),

  route({
    method: "get",
    path: "/repositories/{id}",
    summary: "One repository, with its settings snapshot and a summary of its results",
    tag: "Inventory",
    permission: "inventory:read",
    resource: "repository",
    params: s.idParam,
    response: s.repositoryDetail,
    async handler({ db, params }) {
      const row = await repositoryOr404(db, params.id);
      const score = await db.selectFrom("repository_score").select(scoreColumns).where("repository_id", "=", row.id).executeTakeFirst();
      const open = await db
        .selectFrom("fix_attempt")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("repository_id", "=", row.id)
        .where("state", "=", "open")
        .executeTakeFirstOrThrow();
      return {
        ...toRepository({ ...row, ...score }),
        settings: row.settings,
        results: await statusCounts(db, "repository_id", row.id),
        openPullRequests: Number(open.count),
      };
    },
  }),

  route({
    method: "get",
    path: "/repositories/{id}/results",
    summary: "Current results of a repository, one per recipe",
    tag: "Results",
    permission: "results:read",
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
      select = resultFilters(select, query);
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
    permission: "results:read",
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
          cause: row.cause,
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
    permission: "scan:trigger",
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
    permission: "catalog:read",
    resource: "recipe",
    response: s.page(s.recipe),
    handler: async ({ db }) => ({ items: await recipeRows(db), nextCursor: null }),
  }),

  route({
    method: "get",
    path: "/recipes/{id}",
    summary: "One recipe, with a summary of its results",
    tag: "Catalog",
    permission: "catalog:read",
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
    permission: "results:read",
    resource: "recipe",
    itemResource: ofRepository,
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
      select = resultFilters(select, query);
      return paged(await select.execute(), query.limit, (row) => row.repository_id, toResult);
    },
  }),

  route({
    method: "post",
    path: "/recipes/{id}/run",
    summary: "Evaluate one recipe, and what depends on it, on every repository",
    tag: "Operations",
    permission: "scan:trigger",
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
    permission: "catalog:read",
    resource: "catalog",
    query: s.pageQuery,
    response: s.page(s.catalogVersion),
    async handler({ db, query }) {
      const before = decodeCursor<number>(query.cursor);
      const active = await activeCatalogVersionId(db);
      let select = db
        .selectFrom("catalog_version")
        .select(["id", "control_commit", "digest", "engine_version", "created_at", "issues"])
        // A version built for a preview is not a version of the catalog: it was never the active one.
        .where("preview", "=", false)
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
    permission: "catalog:read",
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
          "catalog_recipe.origin as catalog_origin",
          "catalog_recipe.package",
          "catalog_recipe.package_version",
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
          origin: recipe.catalog_origin ?? recipe.origin,
          package:
            recipe.package !== null && recipe.package_version !== null ? { name: recipe.package, version: recipe.package_version } : null,
        })),
      };
    },
  }),

  route({
    method: "get",
    path: "/runs",
    summary: "Runs, newest first",
    tag: "Operations",
    permission: "runs:read",
    resource: "run",
    // A rescan is about one repository, and names it.
    itemResource: (item: { params: { repositoryId?: number } }) =>
      item.params.repositoryId === undefined ? undefined : { type: "repository", id: String(item.params.repositoryId) },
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
    permission: "scan:trigger",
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
    permission: "runs:read",
    resource: "run",
    params: s.idParam,
    response: s.run,
    // The rescan of a repository is that repository's.
    async redact(result: { id: number; params: { repositoryId?: number } }, allowed) {
      if (result.params.repositoryId !== undefined && !(await allowed({ type: "repository", id: String(result.params.repositoryId) })))
        throw new ApiError(404, "not_found", `Run ${result.id} does not exist`);
      return result;
    },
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
    permission: "results:read",
    resource: "evaluation",
    itemResource: ofRepository,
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
    permission: "audit:read",
    resource: "audit",
    // An entry about one repository is that repository's; the others are the installation's.
    itemResource: (item: { resourceType: string | null; resourceId: string | null }) =>
      item.resourceType === "repository" && item.resourceId !== null ? { type: "repository", id: item.resourceId } : undefined,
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
  ...governanceRoutes,
  ...fixRoutes,
  ...campaignRoutes,
  ...previewRoutes,
  ...tokenRoutes,
  ...badgeRoutes,
];

export { ApiError, type Route } from "./route.ts";
