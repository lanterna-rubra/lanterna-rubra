/**
 * The breaker for auto mode (GRD4): a recipe whose pull requests people keep declining stops
 * opening them by itself. An operator resumes it; so does a new version of the recipe.
 */
import type { Configuration } from "@lanterna-rubra/declarative";
import { audit, clearSwitch, type Db, recipeSwitch, resetSwitch, resumedMark, setSwitch, switches } from "@lanterna-rubra/store";
import { sql } from "kysely";

import type { PlanCatalog } from "../catalog/plan.ts";

export const BREAKER_DAYS = 30;
const RECIPE = "recipe:";
const RESUMED = "resumed:";

export interface Suspension {
  recipeId: string;
  by: string;
  at: string;
  reason: string | null;
  declined?: number;
  decided?: number;
}

/** Recipes whose `auto` is suspended now. */
export async function suspensions(db: Db): Promise<Suspension[]> {
  return (await switches(db))
    .filter((item) => item.name.startsWith(RECIPE))
    .map((item) => ({
      recipeId: item.name.slice(RECIPE.length),
      by: item.set_by,
      at: item.set_at.toISOString(),
      reason: item.reason,
      ...(typeof item.detail.declined === "number" ? { declined: item.detail.declined } : {}),
      ...(typeof item.detail.decided === "number" ? { decided: item.detail.decided } : {}),
    }));
}

/** Let a recipe open pull requests by itself again. What was declined until now is not counted against it again. */
export async function resumeRecipe(db: Db, recipeId: string, by: string, why: string, at = new Date()): Promise<boolean> {
  return db.transaction().execute(async (tx) => {
    const changed = await clearSwitch(tx, recipeSwitch(recipeId));
    if (changed) await resetSwitch(tx, resumedMark(recipeId), by, why, { at: at.toISOString() });
    await audit(tx, {
      actor: by,
      action: "remediation.recipe.resume",
      resourceType: "recipe",
      resourceId: recipeId,
      detail: { changed, why },
    });
    return changed;
  });
}

/**
 * Look at how the pull requests of each recipe were decided in the last thirty days, and
 * suspend `auto` for a recipe whose share of declined ones is over the threshold. A suspended
 * recipe whose code has changed since is resumed: it is another fix now.
 */
export async function checkBreakers(
  db: Db,
  input: { plan: PlanCatalog; remediation: Configuration["remediation"]; now: Date },
): Promise<{ tripped: string[]; resumed: string[]; suspended: Suspension[] }> {
  const { plan, remediation, now } = input;
  let all = await switches(db);
  const resumed: string[] = [];
  for (const item of all.filter((entry) => entry.name.startsWith(RECIPE))) {
    const recipeId = item.name.slice(RECIPE.length);
    const digest = plan.byId.get(recipeId)?.digest;
    if (typeof item.detail.digest === "string" && digest !== undefined && digest !== item.detail.digest) {
      if (await resumeRecipe(db, recipeId, "catalog", "A new version of the recipe.", now)) resumed.push(recipeId);
    }
  }
  // Read again: a recipe that was just resumed has a mark that was not there before.
  if (resumed.length > 0) all = await switches(db);
  const marks = new Map(
    all.filter((entry) => entry.name.startsWith(RESUMED)).map((entry) => [entry.name.slice(RESUMED.length), String(entry.detail.at ?? "")]),
  );
  const still = new Set(
    all
      .filter((entry) => entry.name.startsWith(RECIPE))
      .map((entry) => entry.name.slice(RECIPE.length))
      .filter((id) => !resumed.includes(id)),
  );

  const since = new Date(now.getTime() - BREAKER_DAYS * 86_400_000);
  const decided = await sql<{ recipe_id: string; state: string; ended_at: Date }>`
    select recipe_id, state, ended_at from fix_attempt
    where state in ('merged', 'declined') and ended_at >= ${since} and ended_at <= ${now}`.execute(db);
  const tally = new Map<string, { declined: number; decided: number }>();
  for (const row of decided.rows) {
    const mark = marks.get(row.recipe_id);
    if (mark !== undefined && mark !== "" && row.ended_at.getTime() <= new Date(mark).getTime()) continue;
    const entry = tally.get(row.recipe_id) ?? { declined: 0, decided: 0 };
    entry.decided++;
    if (row.state === "declined") entry.declined++;
    tally.set(row.recipe_id, entry);
  }
  const tripped: string[] = [];
  for (const [recipeId, { declined, decided: count }] of [...tally].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (still.has(recipeId) || count < remediation.declineMinSample || declined / count <= remediation.declineThreshold) continue;
    const reason = `${declined} of its ${count} pull requests that were decided in the last ${BREAKER_DAYS} days were declined.`;
    const set = await db.transaction().execute(async (tx) => {
      const changed = await setSwitch(tx, recipeSwitch(recipeId), "breaker", reason, {
        declined,
        decided: count,
        digest: plan.byId.get(recipeId)?.digest ?? null,
      });
      if (changed)
        await audit(tx, {
          actor: "breaker",
          action: "remediation.recipe.suspend",
          resourceType: "recipe",
          resourceId: recipeId,
          detail: { declined, decided: count, threshold: remediation.declineThreshold },
        });
      return changed;
    });
    if (set) tripped.push(recipeId);
  }
  return { tripped, resumed, suspended: await suspensions(db) };
}
