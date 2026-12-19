/**
 * Campaigns: a recipe's fix rolled out to the repositories a selector covers, so many a run.
 * Begun, paused, resumed and cancelled by an operator; kept in the database, and every change
 * of them in the audit log (T11).
 */
import type { Selector } from "@lanterna-rubra/core";
import {
  activeCampaigns,
  audit,
  type CampaignCounts,
  campaignCounts,
  campaignDays,
  type CampaignRow,
  changeCampaign,
  createCampaign,
  createRun,
  type Db,
  getCampaign,
  listCampaigns,
} from "@lanterna-rubra/store";

import { suspensions } from "../remediation/breaker.ts";
import { connectionModes, coverage, findCandidates } from "../remediation/candidates.ts";
import { actorOf, ApiError, type Route, route } from "./route.ts";
import { activePlan } from "./routes-governance.ts";
import * as s from "./schemas.ts";

const iso = (value: Date | null) => value?.toISOString() ?? null;

const toCampaign = (row: CampaignRow, counts: CampaignCounts) => ({
  id: Number(row.id),
  recipeId: row.recipe_id,
  name: row.name,
  selector: row.selector,
  rate: row.rate,
  state: row.state,
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
  changedBy: row.changed_by,
  changedAt: iso(row.changed_at),
  reason: row.reason,
  endedAt: iso(row.ended_at),
  counts,
});

async function campaignOr404(db: Db, id: number): Promise<CampaignRow> {
  const row = await getCampaign(db, id);
  if (!row) throw new ApiError(404, "not_found", `Campaign ${id} does not exist`);
  return row;
}

async function planOr409(db: Db) {
  const active = await activePlan(db);
  if (!active) throw new ApiError(409, "conflict", "No catalog was built yet.");
  return active;
}

/** What is left for campaigns to do, as a run would find it now. */
async function left(db: Db, campaigns: readonly CampaignRow[]) {
  const active = await planOr409(db);
  const suspended = new Set((await suspensions(db)).map((item) => item.recipeId));
  return findCandidates(db, {
    plan: active.plan,
    config: active.config,
    modes: await connectionModes(db),
    campaigns,
    suspended,
    now: new Date(),
  });
}

async function detail(db: Db, row: CampaignRow, runId: number | null = null) {
  const active = await planOr409(db);
  const counts = (await campaignCounts(db, [Number(row.id)])).get(Number(row.id)) as CampaignCounts;
  const cover = await coverage(db, active.plan, row.recipe_id, row.selector as Selector);
  // What it would still do, were it active: also said of one that is paused.
  const ended = row.state === "completed" || row.state === "cancelled";
  const remaining = ended ? undefined : (await left(db, [row])).campaigns.get(row.id);
  return {
    ...toCampaign(row, counts),
    ...cover,
    remaining: remaining ? remaining.candidates + remaining.waiting : 0,
    days: await campaignDays(db, Number(row.id), active.config.schedule.timezone),
    runId,
  };
}

const change = (path: string, summary: string, from: CampaignRow["state"][], to: CampaignRow["state"], action: string, word: string) =>
  route({
    method: "post",
    path,
    summary,
    tag: "Campaigns",
    permission: "campaigns:manage",
    resource: "installation",
    params: s.idParam,
    body: s.campaignChangeBody,
    response: s.campaignDetail,
    async handler({ db, subject, params, body }) {
      const actor = actorOf(subject);
      const before = await campaignOr404(db, params.id);
      const { row, runId } = await db.transaction().execute(async (tx) => {
        const changed = await changeCampaign(tx, params.id, { from, to, by: actor, ...(body.reason ? { reason: body.reason } : {}) });
        if (!changed) throw new ApiError(409, "conflict", `Campaign ${params.id} is ${before.state}: it cannot be ${word}.`);
        await audit(tx, {
          actor,
          action,
          resourceType: "campaign",
          resourceId: String(params.id),
          detail: { recipeId: changed.recipe_id, ...(body.reason ? { reason: body.reason } : {}) },
        });
        // A campaign that goes on does so at once, not at the next night.
        const run =
          to === "active"
            ? await createRun(tx, {
                kind: "campaign",
                trigger: "api",
                requestedBy: actor,
                params: { campaignId: params.id, recipeId: changed.recipe_id },
              })
            : undefined;
        return { row: changed, runId: run?.id ?? null };
      });
      return detail(db, row, runId);
    },
  });

export const campaignRoutes: Route[] = [
  route({
    method: "get",
    path: "/campaigns",
    summary: "Campaigns, newest first, with what became of the fixes each asked for",
    tag: "Campaigns",
    permission: "fixes:read",
    resource: "installation",
    query: s.campaignQuery,
    response: s.page(s.campaign),
    async handler({ db, query }) {
      const rows = await listCampaigns(db, {
        ...(query.state === undefined ? {} : { states: query.state }),
        ...(query.recipe === undefined ? {} : { recipeId: query.recipe }),
      });
      const counts = await campaignCounts(
        db,
        rows.map((row) => Number(row.id)),
      );
      return { items: rows.map((row) => toCampaign(row, counts.get(Number(row.id)) as CampaignCounts)), nextCursor: null };
    },
  }),

  route({
    method: "post",
    path: "/campaigns/coverage",
    summary: "What a campaign over a recipe and a selector would cover, before it is begun",
    tag: "Campaigns",
    permission: "fixes:read",
    resource: "installation",
    body: s.coverageBody,
    response: s.coverageAnswer,
    async handler({ db, body }) {
      const active = await planOr409(db);
      const recipe = active.plan.byId.get(body.recipeId);
      if (!recipe) throw new ApiError(404, "not_found", `The catalog has no recipe "${body.recipeId}".`);
      const cover = await coverage(db, active.plan, body.recipeId, body.selector as Selector);
      // As a campaign that existed would see it: the same rules, and nothing stored.
      const imagined = {
        id: -1,
        recipe_id: body.recipeId,
        selector: body.selector,
        rate: 1,
        state: "active",
      } as unknown as CampaignRow;
      const would = recipe.manifest.hasFix ? (await left(db, [imagined])).campaigns.get(-1) : undefined;
      return { recipeId: body.recipeId, ...cover, candidates: would?.candidates ?? 0 };
    },
  }),

  route({
    method: "post",
    path: "/campaigns",
    summary: "Begin a campaign: it opens its first pull requests at once, and its rate of them in every run after",
    tag: "Campaigns",
    permission: "campaigns:manage",
    resource: "installation",
    body: s.newCampaignBody,
    status: 201,
    response: s.campaignDetail,
    async handler({ db, subject, body }) {
      const actor = actorOf(subject);
      const active = await planOr409(db);
      const recipe = active.plan.byId.get(body.recipeId);
      if (!recipe) throw new ApiError(404, "not_found", `The catalog has no recipe "${body.recipeId}".`);
      if (!recipe.manifest.hasFix)
        throw new ApiError(409, "no_fix", `The recipe "${body.recipeId}" has no fix: there is nothing to roll out.`);
      const same = (await activeCampaigns(db)).find(
        (item) => item.recipe_id === body.recipeId && JSON.stringify(item.selector) === JSON.stringify(body.selector),
      );
      if (same) throw new ApiError(409, "conflict", `Campaign ${same.id} is active for this recipe and selector already.`);
      const { row, runId } = await db.transaction().execute(async (tx) => {
        const created = await createCampaign(tx, {
          recipeId: body.recipeId,
          ...(body.name === undefined ? {} : { name: body.name }),
          selector: body.selector,
          rate: body.rate,
          by: actor,
        });
        const run = await createRun(tx, {
          kind: "campaign",
          trigger: "api",
          requestedBy: actor,
          params: { campaignId: Number(created.id), recipeId: body.recipeId },
        });
        await audit(tx, {
          actor,
          action: "campaign.begin",
          resourceType: "campaign",
          resourceId: String(created.id),
          detail: { recipeId: body.recipeId, selector: body.selector, rate: body.rate, runId: run.id },
        });
        return { row: created, runId: run.id };
      });
      return detail(db, row, runId);
    },
  }),

  route({
    method: "get",
    path: "/campaigns/{id}",
    summary: "One campaign and its progress: covered, opened, merged, declined, open, rejected, remaining — and the same by day",
    tag: "Campaigns",
    permission: "fixes:read",
    resource: "installation",
    params: s.idParam,
    response: s.campaignDetail,
    handler: async ({ db, params }) => detail(db, await campaignOr404(db, params.id)),
  }),

  change(
    "/campaigns/{id}/pause",
    "Pause a campaign: it opens nothing more until it is resumed",
    ["active"],
    "paused",
    "campaign.pause",
    "paused",
  ),
  change("/campaigns/{id}/resume", "Resume a paused campaign", ["paused"], "active", "campaign.resume", "resumed"),
  change(
    "/campaigns/{id}/cancel",
    "Cancel a campaign: it opens nothing more, and closes nothing that is open",
    ["active", "paused"],
    "cancelled",
    "campaign.cancel",
    "cancelled",
  ),
];
