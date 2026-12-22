/**
 * Fixes: asking for one, following it, reading its change — and the state of everything that
 * writes to repositories, with the switch that stops it.
 */
import type { Subject } from "@lanterna-rubra/core";
import {
  audit,
  clearSwitch,
  createFixAttempt,
  createRun,
  type Db,
  effectiveMode,
  type FixAttemptRow,
  fixEvents,
  FixInProgressError,
  getFixAttempt,
  isSwitched,
  leaseHolder,
  liveAttempt,
  PAUSE_SWITCH,
  REMEDIATOR_LEASE,
  remediatorRunning,
  setSwitch,
  switches,
} from "@lanterna-rubra/store";
import { sql } from "kysely";

import { repoInfoFromRow } from "../catalog/plan.ts";
import { resumeRecipe, suspensions } from "../remediation/breaker.ts";
import { choose, connectionModes, findCandidates, usedBy } from "../remediation/candidates.ts";
import { type FixRefusal, whyNotFixable } from "../remediation/fixes.ts";
import { actorOf, ApiError, decodeCursor, ofRepository, paged, type Route, route } from "./route.ts";
import { activePlan, repositoryOr404 } from "./routes-governance.ts";
import * as s from "./schemas.ts";

const iso = (value: Date | null) => value?.toISOString() ?? null;

export const toFix = (row: FixAttemptRow & { full_name: string }) => ({
  id: row.id,
  repositoryId: row.repository_id,
  repository: row.full_name,
  recipeId: row.recipe_id,
  state: row.state,
  reason: row.reason,
  origin: row.origin,
  requestedBy: row.requested_by,
  previewOnly: row.preview_only,
  runId: row.run_id,
  findingId: row.finding_id,
  baseSha: row.base_sha,
  changeSetHash: row.change_set_hash,
  title: row.title,
  stats: row.stats,
  branch: row.branch,
  pullRequest: row.pr_number !== null && row.pr_url !== null ? { number: row.pr_number, url: row.pr_url } : null,
  takenOver: row.taken_over,
  effect: row.effect,
  diffAvailable: row.diff !== null,
  requestedAt: row.requested_at.toISOString(),
  generatedAt: iso(row.generated_at),
  openedAt: iso(row.opened_at),
  mergedAt: iso(row.merged_at),
  closedAt: iso(row.closed_at),
  endedAt: iso(row.ended_at),
});

async function fixOr404(db: Db, id: number): Promise<FixAttemptRow & { full_name: string }> {
  const row = await getFixAttempt(db, id);
  if (!row) throw new ApiError(404, "not_found", `Fix ${id} does not exist`);
  const repository = await db.selectFrom("repository").select("full_name").where("id", "=", row.repository_id).executeTakeFirst();
  return { ...row, full_name: repository?.full_name ?? "" };
}

type RefusalCode = Extract<
  ApiError["code"],
  | "read_only"
  | "no_fix"
  | "fix_disabled"
  | "not_failing"
  | "fix_in_progress"
  | "declined"
  | "paused"
  | "repository_limit"
  | "conflict"
  | "not_found"
>;
const CODES: Record<FixRefusal, RefusalCode> = {
  read_only: "read_only",
  unknown_recipe: "not_found",
  not_applied: "not_failing",
  no_fix: "no_fix",
  fix_disabled: "fix_disabled",
  not_failing: "not_failing",
  exempt: "not_failing",
  fix_in_progress: "fix_in_progress",
  declined: "declined",
  paused: "paused",
  repository_limit: "repository_limit",
  no_content: "conflict",
};

interface Fixability {
  /** Why not even the change can be shown. */
  preview?: { code: FixRefusal; reason: string };
  /** Why no pull request can be asked for. */
  propose?: { code: FixRefusal; reason: string };
  findingId: number | null;
  declinedUntil: Date | null;
  connectionId: string;
  live?: FixAttemptRow;
}

/**
 * Whether a fix can be had for a pair, said at once and with the reason when it cannot:
 * read-only, no fix, disabled, not failing, one is under way already, declined until a date,
 * paused, or the repository has as many pull requests of ours as it may.
 */
async function fixability(db: Db, repositoryId: number, recipeId: string, override: boolean): Promise<Fixability> {
  const repository = await repositoryOr404(db, repositoryId);
  const connection = await db.selectFrom("connection").selectAll().where("id", "=", repository.connection_id).executeTakeFirstOrThrow();
  const finding = await db
    .selectFrom("finding")
    .select(["id", "declined_until"])
    .where("repository_id", "=", repository.id)
    .where("recipe_id", "=", recipeId)
    .where("closed_at", "is", null)
    .executeTakeFirst();
  const out: Fixability = { findingId: finding?.id ?? null, declinedUntil: finding?.declined_until ?? null, connectionId: connection.id };
  const live = await liveAttempt(db, repository.id, recipeId);
  if (live) out.live = live;

  const active = await activePlan(db);
  const both = (code: FixRefusal, reason: string): Fixability => ({ ...out, preview: { code, reason }, propose: { code, reason } });
  if (!active) return both("unknown_recipe", "No catalog was built yet.");
  if (repository.deleted_at !== null || !repository.in_scope)
    return both("no_content", `Repository ${repository.full_name} is not evaluated any more.`);
  if (repository.head_sha === null) return both("no_content", `Repository ${repository.full_name} has no commits.`);
  const refusal = whyNotFixable(
    active.plan,
    active.plan.resolve(repoInfoFromRow(connection.provider, repository, repository.head_sha)),
    recipeId,
  );
  if (refusal) return both(refusal.code, refusal.reason);
  const state = await db
    .selectFrom("result_state")
    .select("effective_status")
    .where("repository_id", "=", repository.id)
    .where("recipe_id", "=", recipeId)
    .executeTakeFirst();
  if (state?.effective_status !== "fail")
    return both(
      state?.effective_status === "exempt" ? "exempt" : "not_failing",
      state?.effective_status === "exempt"
        ? `An exemption covers "${recipeId}" in this repository.`
        : `The recipe "${recipeId}" does not fail in this repository (${state?.effective_status ?? "it was not evaluated yet"}).`,
    );
  if (live) {
    const where = live.pr_url !== null ? `its pull request is ${live.pr_url}` : `it is ${live.state}`;
    return both("fix_in_progress", `A fix for this recipe in this repository is under way already (fix ${live.id}): ${where}.`);
  }

  // From here on the change can be shown. Whether it can be delivered is another matter.
  const mode = effectiveMode(connection, await remediatorRunning(db));
  const refuse = (code: FixRefusal, reason: string): Fixability => ({ ...out, propose: { code, reason } });
  if (mode.mode !== "read-write") return refuse("read_only", mode.reason ?? "The connection is read-only.");
  if (repository.archived) return refuse("read_only", `Repository ${repository.full_name} is archived: it cannot be written to.`);
  const paused = (await switches(db)).find((item) => item.name === PAUSE_SWITCH);
  if (paused) return refuse("paused", `Remediation was paused by ${paused.set_by}${paused.reason ? `: ${paused.reason}` : "."}`);
  if (active.config.remediation.paused) return refuse("paused", "Remediation is paused in lanterna-rubra.yml (remediation.paused).");
  if (finding?.declined_until && finding.declined_until.getTime() > Date.now() && !override)
    return refuse(
      "declined",
      `A pull request for this finding was declined. Nothing is proposed by itself before ${finding.declined_until.toISOString().slice(0, 10)}; a person may ask anyway (override).`,
    );
  const open = await db
    .selectFrom("fix_attempt")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .where("repository_id", "=", repository.id)
    .where("state", "=", "open")
    .executeTakeFirstOrThrow();
  const limit = active.config.remediation.maxOpenPerRepository;
  if (Number(open.count) >= limit)
    return refuse(
      "repository_limit",
      `The repository has ${open.count} open pull requests of ours; the limit is ${limit} (remediation.maxOpenPerRepository).`,
    );
  return out;
}

const refused = (refusal: { code: FixRefusal; reason: string }) =>
  new ApiError(CODES[refusal.code] === "not_found" ? 404 : 409, CODES[refusal.code], refusal.reason);

async function propose(db: Db, subject: Subject, repositoryId: number, recipeId: string, options: { preview: boolean; override: boolean }) {
  const can = await fixability(db, repositoryId, recipeId, options.override);
  const refusal = options.preview ? can.preview : (can.preview ?? can.propose);
  if (refusal) throw refused(refusal);
  const actor = actorOf(subject);
  try {
    return await db.transaction().execute(async (tx) => {
      // A run of its own, so that the fix can be followed like any other work of the installation.
      const run = await createRun(tx, { kind: "fix", trigger: "api", requestedBy: actor, params: { repositoryId, recipeId } });
      const overridden = options.override && can.declinedUntil !== null && can.declinedUntil.getTime() > Date.now();
      const attempt = await createFixAttempt(tx, {
        repositoryId,
        recipeId,
        connectionId: can.connectionId,
        findingId: can.findingId,
        requestedBy: actor,
        origin: "person",
        previewOnly: options.preview,
        overrideCooldown: overridden,
        runId: run.id,
        cause: options.preview ? `the change was asked for by ${actor}` : `asked for by ${actor}`,
      });
      await tx
        .updateTable("run")
        .set({ params: sql`params || ${JSON.stringify({ fixAttemptId: attempt.id })}::jsonb` })
        .where("id", "=", run.id)
        .execute();
      await audit(tx, {
        actor,
        action: options.preview ? "fix.preview" : "fix.propose",
        resourceType: "repository",
        resourceId: String(repositoryId),
        detail: { fixId: attempt.id, runId: run.id, recipeId, ...(overridden ? { overrodeCooldown: true } : {}) },
      });
      const repository = await tx.selectFrom("repository").select("full_name").where("id", "=", repositoryId).executeTakeFirstOrThrow();
      return toFix({ ...attempt, full_name: repository.full_name });
    });
  } catch (error) {
    // Two people asked at the same moment: one of them gets the other's fix named.
    if (error instanceof FixInProgressError) throw new ApiError(409, "fix_in_progress", error.message);
    throw error;
  }
}

/** Remediation in short, for `/status`: whether anything can be written, and whether something stops it. */
export async function remediationStanding(db: Db): Promise<{ writable: boolean; paused: boolean; dryRun: boolean }> {
  const remediation = (await activePlan(db))?.config.remediation;
  const running = await remediatorRunning(db);
  const connections = await db.selectFrom("connection").selectAll().where("removed_at", "is", null).execute();
  return {
    writable: connections.some((connection) => effectiveMode(connection, running).mode === "read-write"),
    paused: (remediation?.paused ?? false) || (await isSwitched(db, PAUSE_SWITCH)),
    dryRun: remediation?.dryRun ?? false,
  };
}

export const fixRoutes: Route[] = [
  route({
    method: "post",
    path: "/repositories/{id}/recipes/{recipeId}/fix",
    summary: "Propose a fix: have a pull request opened — or, with `preview`, only see the change",
    tag: "Fixes",
    permission: "fix:propose",
    resource: "repository",
    params: s.fixParams,
    body: s.proposeFixBody,
    status: 202,
    response: s.fix,
    handler: ({ db, subject, params, body }) => propose(db, subject, params.id, params.recipeId, body),
  }),

  route({
    method: "get",
    path: "/fixes",
    summary: "Fixes the engine was asked for, newest first",
    tag: "Fixes",
    permission: "fixes:read",
    resource: "fix",
    itemResource: ofRepository,
    query: s.fixQuery,
    response: s.page(s.fix),
    async handler({ db, query }) {
      const from = decodeCursor<number>(query.cursor);
      const oldest = query.order === "oldest";
      let select = db
        .selectFrom("fix_attempt")
        .innerJoin("repository", "repository.id", "fix_attempt.repository_id")
        .selectAll("fix_attempt")
        .select("repository.full_name")
        .orderBy("fix_attempt.id", oldest ? "asc" : "desc")
        .limit(query.limit + 1);
      if (from !== undefined) select = select.where("fix_attempt.id", oldest ? ">" : "<", from);
      if (query.state !== undefined) select = select.where("fix_attempt.state", "in", query.state);
      if (query.recipe !== undefined) select = select.where("fix_attempt.recipe_id", "=", query.recipe);
      if (query.repositoryId !== undefined) select = select.where("fix_attempt.repository_id", "=", query.repositoryId);
      if (query.olderThanDays !== undefined)
        select = select.where("fix_attempt.requested_at", "<=", new Date(Date.now() - query.olderThanDays * 86_400_000));
      return paged(await select.execute(), query.limit, (row) => row.id, toFix);
    },
  }),

  route({
    method: "get",
    path: "/fixes/{id}",
    summary: "One fix, with the files it changes and its history",
    tag: "Fixes",
    permission: "fixes:read",
    resource: "fix",
    params: s.idParam,
    response: s.fixDetail,
    async redact(result: { repositoryId: number }, allowed) {
      if (!(await allowed(ofRepository(result)))) throw new ApiError(404, "not_found", "The fix does not exist");
      return result;
    },
    async handler({ db, params }) {
      const row = await fixOr404(db, params.id);
      return {
        ...toFix(row),
        body: row.body,
        findingMessage: row.finding_message,
        files: (row.change_set?.files ?? []).map((file) => ({ path: file.path, action: file.action, mode: file.mode })),
        events: (await fixEvents(db, row.id)).map((event) => ({
          at: event.at.toISOString(),
          from: event.from_state,
          to: event.to_state,
          cause: event.cause,
        })),
      };
    },
  }),

  route({
    method: "get",
    path: "/fixes/{id}/diff",
    summary: "What a fix changes, as a unified diff",
    tag: "Fixes",
    permission: "fixes:read",
    resource: "fix",
    params: s.idParam,
    response: s.fixDiff,
    async redact(result: { repositoryId: number }, allowed) {
      if (!(await allowed(ofRepository(result)))) throw new ApiError(404, "not_found", "The fix does not exist");
      const { repositoryId: _repositoryId, ...rest } = result;
      return rest;
    },
    async handler({ db, params }) {
      const row = await fixOr404(db, params.id);
      return {
        id: row.id,
        repositoryId: row.repository_id,
        available: row.diff !== null,
        changeSetHash: row.change_set_hash,
        baseSha: row.base_sha,
        files: (row.change_set?.files ?? []).map((file) => ({ path: file.path, action: file.action })),
        diff: row.diff ?? "",
      };
    },
  }),

  route({
    method: "get",
    path: "/repositories/{id}/recipes/{recipeId}/fix",
    summary: "Whether a fix can be proposed for a recipe in a repository, and the fixes there were",
    tag: "Fixes",
    permission: "fixes:read",
    resource: "repository",
    params: s.fixParams,
    response: s.fixability,
    async handler({ db, params }) {
      const can = await fixability(db, params.id, params.recipeId, false);
      const repository = await repositoryOr404(db, params.id);
      const last = await db
        .selectFrom("fix_attempt")
        .selectAll()
        .where("repository_id", "=", params.id)
        .where("recipe_id", "=", params.recipeId)
        .where("ended_at", "is not", null)
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();
      const refusal = can.preview ?? can.propose;
      return {
        repositoryId: params.id,
        recipeId: params.recipeId,
        canPropose: refusal === undefined,
        canPreview: can.preview === undefined,
        refusal: refusal ? { code: CODES[refusal.code] === "not_found" ? "no_fix" : refusal.code, reason: refusal.reason } : null,
        declinedUntil: iso(can.declinedUntil),
        live: can.live ? toFix({ ...can.live, full_name: repository.full_name }) : null,
        last: last ? toFix({ ...last, full_name: repository.full_name }) : null,
      };
    },
  }),

  route({
    method: "get",
    path: "/remediation",
    summary: "Whether the installation may write to repositories, where, and what stops it",
    tag: "Fixes",
    permission: "status:read",
    resource: "installation",
    response: s.remediationStatus,
    // The forecast names repositories: only those the subject may see. The counts stay whole.
    async redact(result: { next: { first: Array<{ repositoryId: number }> } }, allowed) {
      const first = [];
      for (const item of result.next.first) if (await allowed({ type: "repository", id: String(item.repositoryId) })) first.push(item);
      return { ...result, next: { ...result.next, first } };
    },
    async handler({ db }) {
      const active = await activePlan(db);
      const running = await remediatorRunning(db);
      const paused = (await switches(db)).find((item) => item.name === PAUSE_SWITCH);
      const connections = await db.selectFrom("connection").selectAll().where("removed_at", "is", null).orderBy("id").execute();
      const states = await db
        .selectFrom("fix_attempt")
        .select(["state", (eb) => eb.fn.countAll<number>().as("count")])
        .groupBy("state")
        .execute();
      const remediation = active?.config.remediation;
      const suspended = await suspensions(db);
      const campaigns = await db.selectFrom("campaign").selectAll().where("state", "in", ["active", "paused"]).orderBy("id").execute();
      const live = campaigns.filter((campaign) => campaign.state === "active");
      // What the next night would do, by the function the night itself uses.
      const next = {
        candidates: 0,
        wouldOpen: 0,
        held: { run: 0, recipe: 0, repository: 0, campaignRate: 0, stopped: 0 },
        not: {},
        first: [] as unknown[],
      };
      if (active && remediation) {
        const list = await findCandidates(db, {
          plan: active.plan,
          config: active.config,
          modes: await connectionModes(db),
          campaigns: live,
          suspended: new Set(suspended.map((item) => item.recipeId)),
          now: new Date(),
        });
        const choice = choose(
          list.candidates,
          await usedBy(db, -1),
          remediation,
          new Map(live.map((campaign) => [campaign.id, campaign.rate])),
        );
        Object.assign(next, {
          candidates: list.candidates.length,
          wouldOpen: choice.chosen.length,
          held: choice.held,
          not: list.not,
          first: choice.chosen.slice(0, 20).map((item) => ({
            repositoryId: item.repositoryId,
            repository: item.repository,
            recipeId: item.recipeId,
            origin: item.origin,
            ...(item.campaignId === undefined ? {} : { campaignId: Number(item.campaignId) }),
          })),
        });
      }
      return {
        remediator: { leader: (await leaseHolder(db, REMEDIATOR_LEASE)) ?? null },
        paused: paused !== undefined || (remediation?.paused ?? false),
        pausedByConfiguration: remediation?.paused ?? false,
        pausedByOperator: paused ? { by: paused.set_by, at: paused.set_at.toISOString(), reason: paused.reason } : null,
        dryRun: remediation?.dryRun ?? false,
        connections: connections.map((connection) => {
          const mode = effectiveMode(connection, running);
          return {
            id: connection.id,
            provider: connection.provider,
            declared: connection.mode,
            mode: mode.mode,
            code: mode.code ?? null,
            reason: mode.reason ?? null,
            missing: mode.missing ?? [],
            workflows: mode.workflows,
            checkedAt: connection.write_access?.checkedAt ?? null,
          };
        }),
        limits: {
          maxOpenPerRepository: remediation?.maxOpenPerRepository ?? 3,
          maxNewPerRun: remediation?.maxNewPerRun ?? 50,
          maxNewPerRecipePerRun: remediation?.maxNewPerRecipePerRun ?? 20,
          declineCooldownDays: remediation?.declineCooldownDays ?? 30,
          declineThreshold: remediation?.declineThreshold ?? 0.3,
          declineMinSample: remediation?.declineMinSample ?? 10,
        },
        fixes: Object.fromEntries(states.map((row) => [row.state, Number(row.count)])),
        suspended,
        next,
        campaigns: { active: live.length, paused: campaigns.length - live.length },
      };
    },
  }),

  route({
    method: "post",
    path: "/remediation/pause",
    summary: "Stop every write to repositories, now",
    tag: "Fixes",
    permission: "remediation:control",
    resource: "installation",
    body: s.pauseBody,
    response: s.remediationSwitch,
    async handler({ db, subject, body }) {
      const actor = actorOf(subject);
      return db.transaction().execute(async (tx) => {
        const changed = await setSwitch(tx, PAUSE_SWITCH, actor, body.reason);
        // Pressing it twice is not an error, and both are who pressed it.
        await audit(tx, {
          actor,
          action: "remediation.pause",
          resourceType: "installation",
          detail: { changed, ...(body.reason ? { reason: body.reason } : {}) },
        });
        return { paused: true, changed };
      });
    },
  }),

  route({
    method: "post",
    path: "/remediation/resume",
    summary: "Let the installation write again — unless the control repo pauses it too",
    tag: "Fixes",
    permission: "remediation:control",
    resource: "installation",
    response: s.remediationSwitch,
    async handler({ db, subject }) {
      const actor = actorOf(subject);
      const byConfiguration = (await activePlan(db))?.config.remediation.paused ?? false;
      return db.transaction().execute(async (tx) => {
        const changed = await clearSwitch(tx, PAUSE_SWITCH);
        await audit(tx, { actor, action: "remediation.resume", resourceType: "installation", detail: { changed } });
        return { paused: byConfiguration, changed };
      });
    },
  }),

  route({
    method: "get",
    path: "/recipes/{id}/fixes",
    summary: "What became of a recipe's fixes: the funnel, whether auto mode is suspended, and its campaigns",
    tag: "Fixes",
    permission: "fixes:read",
    resource: "recipe",
    params: s.recipeIdParam,
    response: s.recipeFixes,
    async handler({ db, params }) {
      const known = await db.selectFrom("recipe").select("id").where("id", "=", params.id).executeTakeFirst();
      if (!known) throw new ApiError(404, "not_found", `Recipe "${params.id}" does not exist`);
      const active = await activePlan(db);
      const states = await db
        .selectFrom("fix_attempt")
        .select(["state", (eb) => eb.fn.countAll<number>().as("count")])
        .where("recipe_id", "=", params.id)
        .where("preview_only", "=", false)
        .groupBy("state")
        .execute();
      const byState = Object.fromEntries(states.map((row) => [row.state, Number(row.count)]));
      const totals = await sql<{ opened: number; seconds: number | null; merged30: number; declined30: number }>`
        select count(*) filter (where opened_at is not null)::int as opened,
          avg(extract(epoch from merged_at - opened_at)) filter (where state = 'merged')::float8 as seconds,
          count(*) filter (where state = 'merged' and ended_at >= now() - interval '30 days')::int as merged30,
          count(*) filter (where state = 'declined' and ended_at >= now() - interval '30 days')::int as declined30
        from fix_attempt where recipe_id = ${params.id} and not preview_only`.execute(db);
      const fixed = await sql<{ ours: number; otherwise: number }>`
        select count(*) filter (where fixed_by_attempt_id is not null)::int as ours,
          count(*) filter (where fixed_by_attempt_id is null)::int as otherwise
        from finding where recipe_id = ${params.id} and close_reason = 'fixed'`.execute(db);
      const merged = byState.merged ?? 0;
      const declined = byState.declined ?? 0;
      const suspended = (await suspensions(db)).find((item) => item.recipeId === params.id);
      const campaigns = await db
        .selectFrom("campaign")
        .select(["id", "name", "state", "rate"])
        .where("recipe_id", "=", params.id)
        .orderBy("id", "desc")
        .execute();
      return {
        recipeId: params.id,
        hasFix: active?.plan.byId.get(params.id)?.manifest.hasFix ?? false,
        byState,
        opened: totals.rows[0]?.opened ?? 0,
        merged,
        declined,
        open: byState.open ?? 0,
        rejected: byState.rejected ?? 0,
        mergeRate: merged + declined > 0 ? merged / (merged + declined) : null,
        meanSecondsToMerge: totals.rows[0]?.seconds ?? null,
        fixedByPullRequest: fixed.rows[0]?.ours ?? 0,
        fixedOtherwise: fixed.rows[0]?.otherwise ?? 0,
        lastThirtyDays: { merged: totals.rows[0]?.merged30 ?? 0, declined: totals.rows[0]?.declined30 ?? 0 },
        suspended: suspended ? { by: suspended.by, at: suspended.at, reason: suspended.reason } : null,
        campaigns: campaigns.map((row) => ({ ...row, id: Number(row.id) })),
      };
    },
  }),

  route({
    method: "post",
    path: "/remediation/recipes/{id}/resume",
    summary: "Let a recipe open pull requests by itself again, after too many of them were declined",
    tag: "Fixes",
    permission: "remediation:control",
    resource: "installation",
    params: s.recipeIdParam,
    body: s.pauseBody,
    response: s.recipeResume,
    async handler({ db, subject, params, body }) {
      const changed = await resumeRecipe(db, params.id, actorOf(subject), body.reason ?? "Resumed by an operator.");
      return { recipeId: params.id, changed };
    },
  }),
];
