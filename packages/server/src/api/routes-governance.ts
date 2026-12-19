/**
 * The operations that came with policies: what is applied where, exemptions, scores and how
 * they moved, roll-ups, and findings.
 *
 * Nothing here computes a score or a trend. Scores are stored by the run that derived them and
 * trends are read from the daily snapshots, so a request costs the same whatever the size of
 * the organization.
 */
import { calendarDay, daysBetween, type RepoInfo, weightOf } from "@lanterna-rubra/core";
import { type Configuration, configurationDocument } from "@lanterna-rubra/declarative";
import {
  activeCatalogVersionId,
  type Db,
  fullMetrics,
  latestSnapshotDay,
  loadCatalogVersion,
  movers as scoreMovers,
} from "@lanterna-rubra/store";
import { type RawBuilder, type Selectable, sql } from "kysely";
import type { z } from "zod";

import { type PlanCatalog, planCatalog, repoInfoFromRow } from "../catalog/plan.ts";
import { ApiError, attributeConditions, decodeCursor, ofRepository, paged, type Route, route } from "./route.ts";
import * as s from "./schemas.ts";

type RepositoryRow = Selectable<import("@lanterna-rubra/store").Database["repository"]>;

export async function repositoryOr404(db: Db, id: number): Promise<RepositoryRow> {
  const row = await db.selectFrom("repository").selectAll().where("id", "=", id).executeTakeFirst();
  if (!row) throw new ApiError(404, "not_found", `Repository ${id} does not exist`);
  return row;
}

/** The columns of a stored score, for a query that joins `repository_score`. */
export const scoreColumns = [
  "repository_score.score",
  "repository_score.grade",
  "repository_score.capped",
  "repository_score.passed_weight",
  "repository_score.failed_weight",
  "repository_score.critical_failures",
  "repository_score.enforced",
  "repository_score.advisory",
  "repository_score.policies",
  "repository_score.computed_at",
] as const;

type ScoreRow = Selectable<import("@lanterna-rubra/store").Database["repository_score"]>;
export type ScoreColumns = {
  [
    K in
      | "score"
      | "grade"
      | "capped"
      | "passed_weight"
      | "failed_weight"
      | "critical_failures"
      | "enforced"
      | "advisory"
      | "policies"
      | "computed_at"
  ]: ScoreRow[K] | null;
};

const ZERO = { pass: 0, fail: 0, not_applicable: 0, blocked: 0, exempt: 0, error: 0 };

/** A stored score as the API shows it; null where none has been derived. */
export function toScore(row: Partial<ScoreColumns>) {
  if (row.computed_at === undefined || row.computed_at === null) return null;
  return {
    score: row.score ?? null,
    grade: (row.grade ?? null) as "A" | "B" | "C" | "D" | "F" | null,
    capped: row.capped ?? false,
    passedWeight: row.passed_weight ?? 0,
    failedWeight: row.failed_weight ?? 0,
    criticalFailures: row.critical_failures ?? 0,
    enforced: { ...ZERO, ...row.enforced },
    advisory: { ...ZERO, ...row.advisory },
    policies: row.policies ?? [],
    computedAt: row.computed_at,
  };
}

// The active catalog version, prepared once: policies are resolved from it, never from the control repo.
// Kept per database: a version's number says which version only within the database that numbered it.
const plansOf = new WeakMap<Db, Map<number, Promise<{ plan: PlanCatalog; config: Configuration }>>>();

export async function activePlan(db: Db): Promise<{ plan: PlanCatalog; config: Configuration } | undefined> {
  const id = await activeCatalogVersionId(db);
  if (id === undefined) return undefined;
  let plans = plansOf.get(db);
  if (!plans) {
    plans = new Map();
    plansOf.set(db, plans);
  }
  const kept = plans;
  let loaded = plans.get(id);
  if (!loaded) {
    loaded = (async () => {
      const version = await loadCatalogVersion(db, id);
      if (!version) throw new ApiError(404, "not_found", `Catalog version ${id} does not exist`);
      return { plan: planCatalog(version), config: configurationDocument.parse(version.config) };
    })();
    kept.set(id, loaded);
    loaded.catch(() => kept.delete(id));
    for (const key of [...kept.keys()].slice(0, -2)) kept.delete(key);
  }
  return loaded;
}

async function today(db: Db): Promise<string> {
  return calendarDay(new Date(), (await activePlan(db))?.config.schedule.timezone ?? "UTC");
}

const shift = (day: string, days: number) => {
  const moment = new Date(`${day}T00:00:00Z`);
  moment.setUTCDate(moment.getUTCDate() + days);
  return moment.toISOString().slice(0, 10);
};

/** The period a trend is asked for: by default the thirty days up to the latest snapshot. */
async function period(db: Db, query: { from?: string | undefined; to?: string | undefined }): Promise<{ from: string; to: string }> {
  const to = query.to ?? (await latestSnapshotDay(db)) ?? (await today(db));
  const from = query.from ?? shift(to, -30);
  if (from > to)
    throw new ApiError(400, "invalid_request", "The period ends before it begins", [{ path: "from", message: `is after ${to}` }]);
  return { from, to };
}

const and = (conditions: RawBuilder<unknown>[]) => (conditions.length === 0 ? sql`true` : sql.join(conditions, sql` and `));

export const governanceRoutes: Route[] = [
  route({
    method: "get",
    path: "/policies",
    summary: "The policies of the active catalog version, lowest priority first",
    tag: "Policies",
    permission: "catalog:read",
    resource: "policy",
    response: s.page(s.policy),
    async handler({ db }) {
      const active = await activePlan(db);
      return {
        items: (active?.plan.policies ?? []).map((policy) => ({
          name: policy.name,
          priority: policy.priority,
          description: policy.description ?? null,
          file: policy.file ?? null,
          implicit: active?.plan.implicit ?? false,
          selector: policy.selector,
          recipes: policy.recipes.map((entry) => ({
            id: entry.id,
            enforcement: entry.enforcement,
            params: entry.params ?? null,
            weight: entry.weight ?? null,
            fixMode: entry.fixMode ?? "manual",
          })),
        })),
        nextCursor: null,
      };
    },
  }),

  route({
    method: "get",
    path: "/repositories/{id}/policies",
    summary: "The policies that match a repository, and what they resolve to",
    tag: "Policies",
    permission: "catalog:read",
    resource: "repository",
    params: s.idParam,
    response: s.repositoryPolicies,
    async handler({ db, params }) {
      const repository = await repositoryOr404(db, params.id);
      const active = await activePlan(db);
      if (!active) return { repositoryId: repository.id, catalogVersionId: null, matched: [], applied: [], implied: [] };
      const connection = await db.selectFrom("connection").select("provider").where("id", "=", repository.connection_id).executeTakeFirst();
      const repo: RepoInfo = repoInfoFromRow(connection?.provider ?? "", repository, repository.head_sha);
      const resolved = active.plan.resolve(repo);
      const exemptions = active.plan.exemptionIndex.for(repo, await today(db));
      return {
        repositoryId: repository.id,
        catalogVersionId: active.plan.id,
        matched: active.plan.implicit ? [] : resolved.resolution.matched,
        applied: [...resolved.resolution.applied.values()].map((applied) => ({
          recipeId: applied.id,
          enforcement: applied.enforcement,
          weight: weightOf(
            {
              severity: active.plan.byId.get(applied.id)?.manifest.severity ?? "medium",
              ...(applied.weight === undefined ? {} : { weight: applied.weight }),
            },
            active.config.scoring,
          ),
          policy: applied.policy,
          params: applied.params ?? null,
          fixMode: applied.fixMode,
          exemptionId: exemptions.get(applied.id)?.id ?? null,
        })),
        implied: resolved.resolution.implied,
      };
    },
  }),

  route({
    method: "get",
    path: "/exemptions",
    summary: "Exemptions: active, about to end, ended, permanent, and those removed from the control repo",
    tag: "Policies",
    permission: "catalog:read",
    resource: "exemption",
    query: s.exemptionQuery,
    response: s.page(s.exemption),
    async handler({ db, query }) {
      const now = await today(db);
      let select = db.selectFrom("exemption").selectAll().orderBy("id");
      if (query.recipe !== undefined) select = select.where("recipe_id", "=", query.recipe);
      const covered = new Map(
        (
          await sql<{ id: string; results: number; passing: number; failing: number }>`
            select exemption_id as id, count(*)::int as results,
              count(*) filter (where raw_status = 'pass')::int as passing,
              count(*) filter (where raw_status = 'fail')::int as failing
            from result_state where effective_status = 'exempt' and exemption_id is not null group by 1`.execute(db)
        ).rows.map((row) => [row.id, row]),
      );
      const items = (await select.execute()).map((row) => {
        const daysLeft = row.permanent || row.expires === null ? null : daysBetween(now, row.expires);
        const state: (typeof s.EXEMPTION_STATES)[number] =
          row.removed_at !== null
            ? "removed"
            : row.permanent
              ? "permanent"
              : daysLeft !== null && daysLeft < 0
                ? "expired"
                : daysLeft !== null && daysLeft <= 14
                  ? "expiring"
                  : "active";
        const counts = covered.get(row.id);
        return {
          id: row.id,
          recipeId: row.recipe_id,
          repos: row.repos,
          reason: row.reason,
          ticket: row.ticket,
          expires: row.expires,
          permanent: row.permanent,
          file: row.file,
          state,
          daysLeft,
          ageDays: Math.max(0, Math.floor((Date.now() - row.first_seen_at.getTime()) / 86_400_000)),
          firstSeenAt: row.first_seen_at,
          firstCatalogVersionId: row.first_catalog_version_id,
          firstCommit: row.first_commit,
          approvedBy: row.approved_by,
          removedAt: row.removed_at,
          covered: { results: counts?.results ?? 0, passing: counts?.passing ?? 0, failing: counts?.failing ?? 0 },
        };
      });
      // The state follows from the date, so it is filtered here; the register of an organization is small.
      const wanted = items.filter((item) => query.state === undefined || query.state.includes(item.state));
      const after = decodeCursor<string>(query.cursor);
      const rest = after === undefined ? wanted : wanted.filter((item) => item.id > after);
      return paged(
        rest.slice(0, query.limit + 1),
        query.limit,
        (item) => item.id,
        (item) => item,
      );
    },
  }),

  route({
    method: "get",
    path: "/repositories/{id}/trend",
    summary: "The score of a repository, day by day",
    tag: "Scores",
    permission: "scores:read",
    resource: "repository",
    params: s.idParam,
    query: s.periodQuery,
    response: s.page(s.repositoryDay),
    async handler({ db, params, query }) {
      await repositoryOr404(db, params.id);
      const { from, to } = await period(db, query);
      const after = decodeCursor<string>(query.cursor);
      let select = db
        .selectFrom("repo_score_daily")
        .selectAll()
        .where("repository_id", "=", params.id)
        .where("day", ">=", from)
        .where("day", "<=", to)
        .orderBy("day")
        .limit(query.limit + 1);
      if (after !== undefined) select = select.where("day", ">", after);
      return paged(
        await select.execute(),
        query.limit,
        (row) => row.day,
        (row) => ({
          day: row.day,
          score: row.score,
          grade: row.grade,
          passedWeight: row.passed_weight,
          failedWeight: row.failed_weight,
          failing: row.failing,
          advisoryFailing: row.advisory_failing,
          metrics: fullMetrics(row.metrics),
        }),
      );
    },
  }),

  route({
    method: "get",
    path: "/rollups",
    summary: "Group scores on one day: the whole estate, and each value of each roll-up dimension",
    tag: "Scores",
    permission: "scores:read",
    resource: "rollup",
    query: s.rollupQuery,
    response: s.page(s.rollup),
    async handler({ db, query }) {
      const day = query.day ?? (await latestSnapshotDay(db));
      if (day === undefined) return { items: [], nextCursor: null };
      const after = decodeCursor<[string, string]>(query.cursor);
      let select = db
        .selectFrom("rollup_daily")
        .selectAll()
        .where("day", "=", day)
        .orderBy("dimension")
        .orderBy("value")
        .limit(query.limit + 1);
      if (query.dimension !== undefined) select = select.where("dimension", "=", query.dimension);
      if (after !== undefined) select = select.where(sql<boolean>`(dimension, value) > (${after[0]}, ${after[1]})`);
      return paged(await select.execute(), query.limit, (row) => [row.dimension, row.value], toRollup);
    },
  }),

  route({
    method: "get",
    path: "/rollups/{dimension}/trend",
    summary: "The score of one group, day by day",
    tag: "Scores",
    permission: "scores:read",
    resource: "rollup",
    params: s.dimensionParam,
    query: s.rollupTrendQuery,
    response: s.page(s.rollup),
    async handler({ db, params, query }) {
      const { from, to } = await period(db, query);
      const after = decodeCursor<string>(query.cursor);
      let select = db
        .selectFrom("rollup_daily")
        .selectAll()
        .where("dimension", "=", params.dimension)
        .where("value", "=", query.value)
        .where("day", ">=", from)
        .where("day", "<=", to)
        .orderBy("day")
        .limit(query.limit + 1);
      if (after !== undefined) select = select.where("day", ">", after);
      return paged(await select.execute(), query.limit, (row) => row.day, toRollup);
    },
  }),

  route({
    method: "get",
    path: "/recipes/{id}/trend",
    summary: "Where a recipe is applied, how many repositories pass it, day by day",
    tag: "Scores",
    permission: "scores:read",
    resource: "recipe",
    params: s.recipeIdParam,
    query: s.periodQuery,
    response: s.page(s.recipeDay),
    async handler({ db, params, query }) {
      const { from, to } = await period(db, query);
      const after = decodeCursor<string>(query.cursor);
      let select = db
        .selectFrom("recipe_daily")
        .selectAll()
        .where("recipe_id", "=", params.id)
        .where("day", ">=", from)
        .where("day", "<=", to)
        .orderBy("day")
        .limit(query.limit + 1);
      if (after !== undefined) select = select.where("day", ">", after);
      return paged(
        await select.execute(),
        query.limit,
        (row) => row.day,
        (row) => ({
          day: row.day,
          recipeId: row.recipe_id,
          enforced: { ...ZERO, ...row.enforced },
          advisory: { ...ZERO, ...row.advisory },
          compliance: row.compliance,
          metrics: fullMetrics(row.metrics),
        }),
      );
    },
  }),

  route({
    method: "get",
    path: "/annotations",
    summary: "What changed, and when: recipes, policies, scoring and exemptions, newest first",
    tag: "Scores",
    permission: "scores:read",
    resource: "annotation",
    query: s.periodQuery,
    response: s.page(s.annotation),
    async handler({ db, query }) {
      const { from, to } = await period(db, query);
      const before = decodeCursor<[string, number]>(query.cursor);
      let select = db
        .selectFrom("annotation")
        .selectAll()
        .where("day", ">=", from)
        .where("day", "<=", to)
        .orderBy("day", "desc")
        .orderBy("id", "desc")
        .limit(query.limit + 1);
      if (before !== undefined) select = select.where(sql<boolean>`(day, id) < (${before[0]}::date, ${before[1]})`);
      return paged(
        await select.execute(),
        query.limit,
        (row) => [row.day, row.id],
        (row) => ({
          id: row.id,
          day: row.day,
          catalogVersionId: row.catalog_version_id,
          kind: row.kind,
          subject: row.subject,
          detail: row.detail,
        }),
      );
    },
  }),

  route({
    method: "get",
    path: "/movers",
    summary: "The repositories whose score rose most and fell most between two days",
    tag: "Scores",
    permission: "scores:read",
    resource: "repository",
    async redact(result: { risers: Array<{ repositoryId: number }>; fallers: Array<{ repositoryId: number }> }, allowed) {
      const visible = async <T extends { repositoryId: number }>(items: T[]) => {
        const out: T[] = [];
        for (const item of items) if (await allowed(ofRepository(item))) out.push(item);
        return out;
      };
      return { ...result, risers: await visible(result.risers), fallers: await visible(result.fallers) };
    },
    query: s.moversQuery,
    response: s.movers,
    async handler({ db, query }) {
      const to = query.to ?? (await latestSnapshotDay(db));
      // A day without a completed run has no snapshot: the nearest earlier one that has is compared.
      const from = to === undefined ? undefined : await latestSnapshotDay(db, query.from ?? shift(to, -7));
      if (to === undefined || from === undefined || from >= to) return { from: from ?? null, to: to ?? null, risers: [], fallers: [] };
      const found = await scoreMovers(db, from, to, query.limit);
      const shape = (mover: (typeof found.risers)[number]) => ({
        repositoryId: mover.repositoryId,
        repository: mover.fullName,
        from: mover.from,
        to: mover.to,
        delta: mover.delta,
      });
      return { from, to, risers: found.risers.map(shape), fallers: found.fallers.map(shape) };
    },
  }),

  route({
    method: "get",
    path: "/attributes",
    summary: "The attribute names and values that exist among evaluated repositories, for filters",
    tag: "Inventory",
    permission: "inventory:read",
    resource: "repository",
    response: s.page(s.attribute),
    async handler({ db }) {
      const rows = await sql<{ name: string; value: string; repositories: number }>`
        with pairs as (
          select entry.key as name, item.value as value, count(*)::int as repositories
          from repository
          cross join lateral jsonb_each(repository.attributes) as entry
          cross join lateral jsonb_array_elements_text(
            case when jsonb_typeof(entry.value) = 'array' then entry.value else jsonb_build_array(entry.value) end
          ) as item(value)
          where repository.in_scope
          group by 1, 2
        ), ranked as (
          select *, row_number() over (partition by name order by repositories desc, value) as position from pairs
        )
        select name, value, repositories from ranked where position <= 200 order by name, position`.execute(db);
      const byName = new Map<string, Array<{ value: string; repositories: number }>>();
      for (const row of rows.rows) {
        const values = byName.get(row.name) ?? [];
        values.push({ value: row.value, repositories: row.repositories });
        byName.set(row.name, values);
      }
      return { items: [...byName].map(([name, values]) => ({ name, values })), nextCursor: null };
    },
  }),

  route({
    method: "get",
    path: "/findings",
    summary: "Failures of applied recipes, from when each began to when it ended, oldest first",
    tag: "Results",
    permission: "results:read",
    resource: "finding",
    itemResource: ofRepository,
    query: s.findingQuery,
    response: s.page(s.finding),
    async handler({ db, query }) {
      const age = FINDING_AGE;
      const conditions = findingConditions(query);
      const after = decodeCursor<[string, number]>(query.cursor);
      if (after !== undefined) conditions.push(sql`(finding.opened_at, finding.id) > (${after[0]}::timestamptz, ${after[1]})`);
      const rows = await sql<{
        id: number;
        repository_id: number;
        full_name: string;
        recipe_id: string;
        title: string | null;
        severity: string | null;
        enforcement: "advisory" | "enforced";
        regression: boolean;
        opened_at: Date;
        closed_at: Date | null;
        close_reason: "fixed" | "exempted" | "not_applicable" | "not_applied" | "out_of_scope" | null;
        age_days: number;
        message: string | null;
        position: string;
        has_fix: boolean;
        declined_until: Date | null;
        fix: { id: number; state: string; origin: string; pr_number: number | null; pr_url: string | null } | null;
        fixed_by: { id: number; pr_number: number | null; pr_url: string | null } | null;
      }>`
        select finding.id, finding.repository_id, repository.full_name, finding.recipe_id, recipe.title, recipe.severity,
          finding.enforcement, finding.regression, finding.opened_at, finding.closed_at, finding.close_reason,
          ${age} as age_days, state.message,
          to_char(finding.opened_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as position,
          ${HAS_FIX} as has_fix, finding.declined_until,
          (select to_jsonb(latest) from (
            select a.id, a.state, a.origin, a.pr_number, a.pr_url from fix_attempt a
            where a.finding_id = finding.id and not a.preview_only order by a.id desc limit 1) latest) as fix,
          (select to_jsonb(merged) from (
            select a.id, a.pr_number, a.pr_url from fix_attempt a where a.id = finding.fixed_by_attempt_id) merged) as fixed_by
        from finding
        join repository on repository.id = finding.repository_id
        left join recipe on recipe.id = finding.recipe_id
        left join result_state as state
          on finding.closed_at is null and state.repository_id = finding.repository_id and state.recipe_id = finding.recipe_id
        where ${and(conditions)}
        order by finding.opened_at, finding.id
        limit ${query.limit + 1}`.execute(db);
      return paged(
        rows.rows,
        query.limit,
        (row) => [row.position, row.id],
        (row) => ({
          id: row.id,
          repositoryId: row.repository_id,
          repository: row.full_name,
          recipeId: row.recipe_id,
          title: row.title ?? row.recipe_id,
          severity: row.severity ?? "medium",
          enforcement: row.enforcement,
          regression: row.regression,
          openedAt: row.opened_at,
          closedAt: row.closed_at,
          closeReason: row.close_reason,
          ageDays: row.age_days,
          message: row.message,
          fixAvailable: row.has_fix,
          fix: row.fix
            ? {
                id: Number(row.fix.id),
                state: row.fix.state,
                origin: row.fix.origin,
                pullRequest:
                  row.fix.pr_number !== null && row.fix.pr_url !== null ? { number: row.fix.pr_number, url: row.fix.pr_url } : null,
              }
            : null,
          declinedUntil: row.declined_until !== null && row.declined_until.getTime() > Date.now() ? row.declined_until : null,
          fixedByPullRequest:
            row.fixed_by && row.fixed_by.pr_number !== null && row.fixed_by.pr_url !== null
              ? { fixId: Number(row.fixed_by.id), number: row.fixed_by.pr_number, url: row.fixed_by.pr_url }
              : null,
        }),
      );
    },
  }),

  route({
    method: "get",
    path: "/findings/summary",
    summary: "How many findings the same filters select, by severity and by enforcement",
    tag: "Results",
    permission: "results:read",
    resource: "finding",
    query: s.findingSummaryQuery,
    response: s.findingSummary,
    async handler({ db, query }) {
      // Counted per recipe first, and the recipes' severities looked up afterwards: the overview
      // asks this of every open finding there is, and a join per finding is what it would wait
      // for. The other tables are joined only where a filter needs them.
      const attributes = (query.attribute?.length ?? 0) > 0;
      const rows = await sql<{
        severity: string | null;
        enforcement: "advisory" | "enforced";
        n: number;
        regressions: number;
        oldest: number | null;
      }>`
        select recipe.severity, counted.enforcement, sum(counted.n)::int as n, sum(counted.regressions)::int as regressions,
          max(greatest(0, floor(extract(epoch from counted.longest) / 86400))::int) as oldest
        from (
          select finding.recipe_id, finding.enforcement, count(*) as n, count(*) filter (where finding.regression) as regressions,
            max(coalesce(finding.closed_at, now()) - finding.opened_at) as longest
          from finding
          ${attributes ? sql`join repository on repository.id = finding.repository_id` : sql``}
          ${query.severity !== undefined ? sql`join recipe on recipe.id = finding.recipe_id` : sql``}
          where ${and(findingConditions(query))}
          group by finding.recipe_id, finding.enforcement
        ) counted
        left join recipe on recipe.id = counted.recipe_id
        group by recipe.severity, counted.enforcement`.execute(db);
      const summary = {
        total: 0,
        regressions: 0,
        bySeverity: { critical: 0, high: 0, medium: 0, low: 0 },
        byEnforcement: { enforced: 0, advisory: 0 },
        oldestDays: null as number | null,
      };
      for (const row of rows.rows) {
        const severity = (row.severity ?? "medium") as keyof typeof summary.bySeverity;
        summary.total += row.n;
        summary.regressions += row.regressions;
        if (severity in summary.bySeverity) summary.bySeverity[severity] += row.n;
        summary.byEnforcement[row.enforcement] += row.n;
        if (row.oldest !== null) summary.oldestDays = Math.max(summary.oldestDays ?? 0, row.oldest);
      }
      return summary;
    },
  }),
];

const FINDING_AGE = sql`greatest(0, floor(extract(epoch from coalesce(finding.closed_at, now()) - finding.opened_at) / 86400))::int`;

/** The filters of the findings list, for a query that joins `finding`, `repository` and `recipe`. */
function findingConditions(query: z.infer<typeof s.findingSummaryQuery>): RawBuilder<unknown>[] {
  const conditions: RawBuilder<unknown>[] = [];
  if (query.state === "open") conditions.push(sql`finding.closed_at is null`);
  if (query.state === "closed") conditions.push(sql`finding.closed_at is not null`);
  if (query.recipe !== undefined) conditions.push(sql`finding.recipe_id = ${query.recipe}`);
  if (query.repositoryId !== undefined) conditions.push(sql`finding.repository_id = ${query.repositoryId}`);
  if (query.enforcement !== undefined) conditions.push(sql`finding.enforcement = ${query.enforcement}`);
  if (query.regression !== undefined) conditions.push(sql`finding.regression = ${query.regression === "true"}`);
  if (query.severity !== undefined) conditions.push(sql`recipe.severity in (${sql.join(query.severity)})`);
  if (query.minAgeDays !== undefined) conditions.push(sql`${FINDING_AGE} >= ${query.minAgeDays}`);
  if (query.maxAgeDays !== undefined) conditions.push(sql`${FINDING_AGE} <= ${query.maxAgeDays}`);
  conditions.push(...(attributeConditions(query.attribute) as unknown as RawBuilder<unknown>[]));
  if (query.fixAvailable !== undefined) conditions.push(query.fixAvailable === "true" ? HAS_FIX : sql`not ${HAS_FIX}`);
  if (query.declined !== undefined)
    conditions.push(
      query.declined === "true"
        ? sql`(finding.declined_until is not null and finding.declined_until > now())`
        : sql`(finding.declined_until is null or finding.declined_until <= now())`,
    );
  return conditions;
}

/** Whether the recipe of a `finding` row in scope has a fix, in the catalog version that is active. */
const HAS_FIX = sql<boolean>`exists (
  select 1 from catalog_recipe
  join recipe_version on recipe_version.digest = catalog_recipe.digest
  where catalog_recipe.recipe_id = finding.recipe_id
    and catalog_recipe.catalog_version_id = (
      select catalog_version_id from run
      where catalog_version_id is not null and kind <> 'preview' and status in ('running', 'completed') order by id desc limit 1)
    and (recipe_version.manifest ->> 'hasFix')::boolean)`;

function toRollup(row: Selectable<import("@lanterna-rubra/store").Database["rollup_daily"]>) {
  return {
    day: row.day,
    dimension: row.dimension,
    value: row.value,
    score: row.score,
    repositories: row.repositories,
    unscored: row.unscored,
    grades: row.grades,
    metrics: fullMetrics(row.metrics),
  };
}
