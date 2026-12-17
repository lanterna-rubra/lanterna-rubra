import { type Selectable, sql } from "kysely";

import { json, type Querier } from "./db.ts";
import type { CampaignTable } from "./schema.ts";

export type CampaignRow = Selectable<CampaignTable>;

export interface NewCampaign {
  recipeId: string;
  name?: string;
  selector?: CampaignRow["selector"];
  rate: number;
  by: string;
}

export async function createCampaign(db: Querier, input: NewCampaign): Promise<CampaignRow> {
  return db
    .insertInto("campaign")
    .values({
      recipe_id: input.recipeId,
      name: input.name ?? null,
      selector: json(input.selector ?? {}),
      rate: input.rate,
      state: "active",
      created_by: input.by,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function getCampaign(db: Querier, id: number): Promise<CampaignRow | undefined> {
  return db.selectFrom("campaign").selectAll().where("id", "=", id).executeTakeFirst();
}

export async function listCampaigns(
  db: Querier,
  filter: { states?: readonly CampaignRow["state"][]; recipeId?: string } = {},
): Promise<CampaignRow[]> {
  let query = db.selectFrom("campaign").selectAll().orderBy("id", "desc");
  if (filter.states !== undefined) query = query.where("state", "in", filter.states);
  if (filter.recipeId !== undefined) query = query.where("recipe_id", "=", filter.recipeId);
  return query.execute();
}

/** Campaigns that open pull requests now, oldest first: the order in which they are served. */
export async function activeCampaigns(db: Querier): Promise<CampaignRow[]> {
  return db.selectFrom("campaign").selectAll().where("state", "=", "active").orderBy("id").execute();
}

/**
 * Move a campaign from one state to another, and say who did and why. Undefined — and nothing
 * changed — when it is not in a state the change starts from.
 */
export async function changeCampaign(
  db: Querier,
  id: number,
  change: { from: readonly CampaignRow["state"][]; to: CampaignRow["state"]; by: string; reason?: string; at?: Date },
): Promise<CampaignRow | undefined> {
  const at = change.at ?? new Date();
  return db
    .updateTable("campaign")
    .set({
      state: change.to,
      changed_by: change.by,
      changed_at: at,
      reason: change.reason ?? null,
      ended_at: change.to === "completed" || change.to === "cancelled" ? at : null,
    })
    .where("id", "=", id)
    .where("state", "in", change.from)
    .returningAll()
    .executeTakeFirst();
}

/** What became of the fixes a campaign asked for. */
export interface CampaignCounts {
  /** Pull requests it opened, whatever became of them. */
  opened: number;
  merged: number;
  declined: number;
  /** Open now. */
  open: number;
  /** Fixes that were not delivered because they did not hold: the recipe's fix does not work there. */
  rejected: number;
  /** Fixes that ended otherwise without a pull request: refused by the provider, or no longer needed. */
  other: number;
  /** Being generated or delivered now. */
  underWay: number;
  /** Verified and not delivered, in dry-run mode. */
  dryRun: number;
}

const COUNTS = sql`
  count(*) filter (where opened_at is not null)::int as opened,
  count(*) filter (where state = 'merged')::int as merged,
  count(*) filter (where state = 'declined')::int as declined,
  count(*) filter (where state = 'open')::int as open,
  count(*) filter (where state = 'rejected')::int as rejected,
  count(*) filter (where state in ('failed', 'not_needed', 'abandoned', 'obsolete') and opened_at is null)::int as other,
  count(*) filter (where state in ('requested', 'generating', 'verified', 'delivering'))::int as under_way,
  count(*) filter (where state = 'dry_run')::int as dry_run`;

type CountsRow = {
  opened: number;
  merged: number;
  declined: number;
  open: number;
  rejected: number;
  other: number;
  under_way: number;
  dry_run: number;
};
const toCounts = (row: CountsRow | undefined): CampaignCounts => ({
  opened: row?.opened ?? 0,
  merged: row?.merged ?? 0,
  declined: row?.declined ?? 0,
  open: row?.open ?? 0,
  rejected: row?.rejected ?? 0,
  other: row?.other ?? 0,
  underWay: row?.under_way ?? 0,
  dryRun: row?.dry_run ?? 0,
});

export async function campaignCounts(db: Querier, ids: readonly number[]): Promise<Map<number, CampaignCounts>> {
  const out = new Map<number, CampaignCounts>(ids.map((id) => [id, toCounts(undefined)]));
  if (ids.length === 0) return out;
  const rows = await sql<CountsRow & { campaign_id: number }>`
    select campaign_id, ${COUNTS} from fix_attempt where campaign_id in (${sql.join(ids)}) group by 1`.execute(db);
  for (const row of rows.rows) out.set(Number(row.campaign_id), toCounts(row));
  return out;
}

export interface CampaignDay {
  day: string;
  opened: number;
  merged: number;
  declined: number;
  rejected: number;
}

/** What a campaign did on each day something happened, in the installation's time zone. */
export async function campaignDays(db: Querier, id: number, timeZone: string): Promise<CampaignDay[]> {
  const rows = await sql<CampaignDay>`
    select to_char(day, 'YYYY-MM-DD') as day,
      count(*) filter (where what = 'opened')::int as opened,
      count(*) filter (where what = 'merged')::int as merged,
      count(*) filter (where what = 'declined')::int as declined,
      count(*) filter (where what = 'rejected')::int as rejected
    from (
      select (opened_at at time zone ${timeZone})::date as day, 'opened' as what from fix_attempt where campaign_id = ${id} and opened_at is not null
      union all
      select (merged_at at time zone ${timeZone})::date, 'merged' from fix_attempt where campaign_id = ${id} and state = 'merged' and merged_at is not null
      union all
      select (ended_at at time zone ${timeZone})::date, 'declined' from fix_attempt where campaign_id = ${id} and state = 'declined'
      union all
      select (ended_at at time zone ${timeZone})::date, 'rejected' from fix_attempt where campaign_id = ${id} and state = 'rejected'
    ) events
    group by 1 order by 1`.execute(db);
  return rows.rows;
}
