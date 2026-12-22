import { calendarDay, type ScopeExclusions } from "@lanterna-rubra/core";
import { type Configuration, deepEqual, storedConfiguration, storedConfigurationOrNone } from "@lanterna-rubra/declarative";
import {
  audit,
  type CatalogVersion,
  type Db,
  ensureRunTrace,
  getRun,
  jobCounts,
  lastReadCatalogVersionId,
  loadCatalogVersion,
  pruneChangeSets,
  pruneEvaluations,
  prunePreviews,
  type Querier,
  recordStage,
  type RunRow,
  suspendedRecipes,
  syncConnections,
  updateRun,
  writeSnapshots,
} from "@lanterna-rubra/store";
import { sql } from "kysely";

import { buildCatalog, CatalogBuildError, type CatalogBuildOptions } from "../catalog/catalog-build.ts";
import { planCatalog } from "../catalog/plan.ts";
import type { ConnectionRef, ControlSource, CoreDeps, ProviderKit } from "../deps.ts";
import { type RemediateResult, remediateRun } from "../remediation/remediate.ts";
import {
  formatTraceparent,
  OFF,
  parseTraceparent,
  type SpanContext,
  stageContext,
  type Telemetry,
  type Tracer,
} from "../telemetry/index.ts";
import { type InventoryResult, syncConnection, syncRepository } from "./inventory.ts";
import { type PlanResult, planRun } from "./planner.ts";
import { executePreview, failPreview } from "./preview.ts";
import { type ResolveResult, resolveRun } from "./resolve.ts";

export interface PipelineDeps extends CoreDeps {
  kit: ProviderKit;
  control: ControlSource;
  catalogOptions?: CatalogBuildOptions;
}

/** The control repo, as the one that acts in the audit log: a change there was merged by somebody its history names. */
export const CONTROL_REPO_ACTOR = "control repo";

/**
 * Who reaches the installation is decided in the control repo. When a run reads a version whose
 * `access` is not what the version before it said, the audit log gets an entry with both and
 * with the commit — once for the run, however often its first stage is taken up again.
 */
async function recordAccessChange(
  db: Db,
  change: { run: number; before: number | undefined; version: number; commit: string | undefined; access: Configuration["access"] },
): Promise<void> {
  if (change.before === change.version) return;
  const unset: Configuration["access"] = { signIn: {}, session: {} };
  let from = unset;
  if (change.before !== undefined) {
    const row = await db.selectFrom("catalog_version").select("config").where("id", "=", change.before).executeTakeFirst();
    from = storedConfigurationOrNone(row?.config)?.access ?? unset;
  }
  if (deepEqual(from, change.access)) return;
  const recorded = await db
    .selectFrom("audit_log")
    .select("id")
    .where("action", "=", "access.changed")
    .where("resource_type", "=", "run")
    .where("resource_id", "=", String(change.run))
    .executeTakeFirst();
  if (recorded) return;
  await audit(db, {
    actor: CONTROL_REPO_ACTOR,
    action: "access.changed",
    resourceType: "run",
    resourceId: String(change.run),
    detail: { catalogVersion: change.version, commit: change.commit ?? null, from, to: change.access },
  });
}

export interface PipelineOptions {
  /** Checked between steps; set when this scheduler stops leading or is shutting down. */
  signal?: { aborted: boolean };
  /** How often the queue is looked at while jobs are being evaluated. */
  pollMs?: number;
  now?: () => Date;
}

/** Thrown to leave a run exactly where it is, to be continued later or by another scheduler. */
export class RunInterrupted extends Error {
  override readonly name = "RunInterrupted";
}

export const STAGES = ["catalog", "inventory", "plan", "evaluate", "resolve", "remediate", "finalize"] as const;
export type StageName = (typeof STAGES)[number];

/**
 * The span of a run that has ended, put together from what is stored of it — so that whichever
 * scheduler sees the run end sends it, and a run that changed hands is still one span.
 */
export function emitRunSpan(tracer: Tracer, run: RunRow): void {
  const context = parseTraceparent(run.trace);
  if (!context || run.started_at === null || run.finished_at === null) return;
  tracer.emit({
    traceId: context.traceId,
    spanId: context.spanId,
    name: `run ${run.kind}`,
    kind: "internal",
    start: run.started_at.getTime(),
    end: Math.max(run.finished_at.getTime(), run.started_at.getTime()),
    attributes: { "lr.run.id": run.id, "lr.run.kind": run.kind, "lr.run.trigger": run.trigger, "lr.run.status": run.status },
    events: [],
    ...(run.status === "failed" ? { error: run.error ?? "the run failed" } : {}),
  });
}

/** Count a run that ended, and what it found. */
export function countRun(telemetry: Telemetry, run: RunRow): void {
  const { metrics } = telemetry;
  metrics.runs.inc({ kind: run.kind, status: run.status });
  if (run.status !== "completed" || run.kind === "preview") return;
  const health = run.health as {
    findings?: { opened?: number; closed?: number; regressions?: number };
    inconsistencies?: Array<{ count?: number }>;
  };
  metrics.findings.inc({ outcome: "opened" }, Number(health.findings?.opened ?? 0));
  metrics.findings.inc({ outcome: "closed" }, Number(health.findings?.closed ?? 0));
  metrics.findings.inc({ outcome: "regressed" }, Number(health.findings?.regressions ?? 0));
  metrics.inconsistencies.inc(
    {},
    (health.inconsistencies ?? []).reduce((sum, item) => sum + Number(item.count ?? 0), 0),
  );
}

/**
 * Drive one run through the stages of SPEC §6.1.
 *
 * Every stage is idempotent and its completion is recorded, so a run can be picked up at any
 * point: by the same scheduler after a restart, or by a standby after the leader disappeared.
 * A stage that was completed is never repeated.
 */
export async function executeRun(deps: PipelineDeps, started: RunRow, options: PipelineOptions = {}): Promise<RunRow> {
  const telemetry = deps.telemetry ?? OFF;
  const { tracer } = telemetry;
  let first = started;
  // The run's trace begins with the first scheduler that drives it and traces; whoever
  // continues the run continues the trace.
  if (tracer.enabled && first.trace === null) {
    first = { ...first, trace: await ensureRunTrace(deps.db, first.id, formatTraceparent(tracer.newContext())) };
  }
  // Everything below is within the run's span: what it starts is under it, what it logs names it.
  const ended = await tracer.run(tracer.remote(parseTraceparent(first.trace)), () => driveRun(deps, telemetry, first, options));
  emitRunSpan(tracer, ended);
  countRun(telemetry, ended);
  return ended;
}

async function driveRun(deps: PipelineDeps, telemetry: Telemetry, started: RunRow, options: PipelineOptions): Promise<RunRow> {
  const { db } = deps;
  const { metrics, tracer } = telemetry;
  const now = options.now ?? (() => new Date());
  const log = deps.log.child({ run: started.id, kind: started.kind });
  let run = started;
  const reload = async () => {
    run = (await getRun(db, run.id)) as RunRow;
  };
  const checkpoint = () => {
    if (options.signal?.aborted) throw new RunInterrupted();
  };

  /** Run a stage unless it already finished; return what it recorded. */
  const stage = async <T extends Record<string, unknown>>(
    name: StageName,
    body: (tx: Querier) => Promise<T>,
    atomic = false,
  ): Promise<T> => {
    const done = run.stages[name];
    if (done?.finishedAt !== undefined) return (done.detail ?? {}) as T;
    checkpoint();
    const startedAt = done?.startedAt ?? now().toISOString();
    if (done === undefined) await recordStage(db, run.id, name, { startedAt });
    // One span for a stage, whoever finishes it: it has the identifier every process derives,
    // and begins when the stage first began. A stage that is left unfinished sends none.
    const context = stageContext(run, name);
    const span = tracer.start(`stage ${name}`, {
      ...(context ? { context, parent: parseTraceparent(run.trace) as SpanContext } : {}),
      start: new Date(startedAt).getTime(),
      attributes: { "lr.run.id": run.id, "lr.run.kind": run.kind, "lr.stage": name },
    });
    return tracer.run(span, async () => {
      log.info("stage started", { stage: name, resumed: done !== undefined });
      let finishedAt = startedAt;
      const finish = async (querier: Querier): Promise<T> => {
        const detail = await body(querier);
        finishedAt = now().toISOString();
        await recordStage(querier, run.id, name, { startedAt, finishedAt, detail });
        return detail;
      };
      let detail: T;
      try {
        // An atomic stage and the record of its completion are one transaction.
        detail = atomic ? await db.transaction().execute(finish) : await finish(db);
      } catch (error) {
        // The run ends here, and so does the stage. Any other failure leaves the stage to be taken up again.
        if (error instanceof CatalogBuildError) {
          span.fail(error.message);
          span.end(now().getTime());
        }
        throw error;
      }
      await reload();
      span.end(new Date(finishedAt).getTime());
      metrics.runStageSeconds.observe(
        { kind: run.kind, stage: name },
        (new Date(finishedAt).getTime() - new Date(startedAt).getTime()) / 1000,
      );
      log.info("stage finished", { stage: name, ...detail });
      return detail;
    });
  };

  if (run.status === "pending") {
    const at = now();
    await updateRun(db, run.id, { status: "running", started_at: at, clock: run.clock ?? at });
    await reload();
    log.info("run started", { trigger: run.trigger });
  }

  try {
    // A preview is a run of its own shape: a catalog that is not activated, no inventory, and
    // nothing derived or recorded at the end.
    if (run.kind === "preview") {
      await executePreview({ deps, run, stage, checkpoint, now, log, pollMs: options.pollMs ?? 1_000 });
      await updateRun(db, run.id, { status: "completed", stage: null, finished_at: now(), error: null });
      await reload();
      log.info("run completed", { health: run.health });
      return run;
    }

    // Stage 1 — configuration and catalog.
    const catalogStage = await stage("catalog", async () => {
      const built = await buildCatalog(deps, deps.control, { ...deps.catalogOptions, now });
      // What the control repo said the time before this run read it.
      const before = await lastReadCatalogVersionId(db, run.id);
      await updateRun(db, run.id, { catalog_version_id: built.id });
      const version = await loadCatalogVersion(db, built.id);
      const parsed = storedConfiguration(version?.config);
      await syncConnections(db, parsed.connections);
      await recordAccessChange(db, { run: run.id, before, version: built.id, commit: built.commit, access: parsed.access });
      return {
        catalogVersionId: built.id,
        built: built.built,
        commit: built.commit ?? null,
        recipes: version?.recipes.length ?? 0,
        warnings: version?.issues.map((issue) => issue.message) ?? [],
      };
    });
    const version = await loadCatalogVersion(db, catalogStage.catalogVersionId);
    if (!version) throw new Error(`Catalog version ${catalogStage.catalogVersionId} does not exist`);
    const config: Configuration = storedConfiguration(version.config);
    const exclusions: ScopeExclusions = config.scope.exclude;

    // Stage 2 — inventory.
    await stage("inventory", async () => {
      const connections: InventoryResult[] = [];
      // A campaign that begins acts on what is stored: nothing is listed, nothing is evaluated.
      if (run.kind === "campaign") return { skipped: "a campaign acts on the results that are stored" };
      if (run.kind === "rescan" || run.kind === "fix") {
        const target = await db
          .selectFrom("repository")
          .innerJoin("connection", "connection.id", "repository.connection_id")
          .select([
            "repository.full_name",
            "connection.id",
            "connection.provider",
            "connection.organization",
            "connection.project",
            "connection.api_url",
          ])
          .where("repository.id", "=", run.params.repositoryId ?? -1)
          .executeTakeFirst();
        if (!target) throw new CatalogBuildError([`Repository ${run.params.repositoryId} is not in the inventory`]);
        const connection: ConnectionRef = {
          id: target.id,
          provider: target.provider,
          organization: target.organization,
          project: target.project,
          apiUrl: target.api_url,
        };
        const found = await syncRepository(deps, deps.kit.provider(connection), connection, target.full_name, exclusions);
        return { repository: target.full_name, found };
      }
      for (const item of config.connections) {
        checkpoint();
        const connection: ConnectionRef = {
          id: item.id,
          provider: item.provider,
          organization: item.organization,
          project: item.project ?? null,
          apiUrl: item.apiUrl ?? null,
        };
        try {
          connections.push(await syncConnection(deps, deps.kit.provider(connection), connection, exclusions));
        } catch (error) {
          connections.push({
            connectionId: item.id,
            repositories: 0,
            inScope: 0,
            deleted: 0,
            requests: {},
            error: (error as Error).message,
          });
          log.warn("connection could not be synced", { connection: item.id, error: (error as Error).message });
        }
      }
      return { connections };
    });

    // Stage 3 — plan. The jobs and the fact that planning is done are stored together.
    const plan = await stage<PlanResult & Record<string, unknown>>(
      "plan",
      async (tx) => ({
        ...(await planRun(tx, {
          runId: run.id,
          kind: run.kind,
          params: run.params,
          clock: run.clock as Date,
          catalog: planCatalog(version),
        })),
      }),
      true,
    );

    // Stage 4 — evaluate: the workers do it; the scheduler waits for the queue to drain.
    const evaluated = await stage("evaluate", async () => {
      for (;;) {
        const counts = await jobCounts(db, run.id);
        if (counts.queued + counts.active === 0) return { ...counts };
        checkpoint();
        await Bun.sleep(options.pollMs ?? 1_000);
      }
    });

    // Stage 5 — what counts: effective statuses, findings and scores, from the policies and
    // exemptions of the catalog version on the run's day. No content and no provider involved.
    const today = calendarDay(run.clock as Date, config.schedule.timezone);
    const resolved = await stage<ResolveResult & Record<string, unknown>>("resolve", async () => {
      const previous = await previousCatalogVersion(db, run.id);
      const previousConfig = previous ? storedConfigurationOrNone(previous.config) : undefined;
      const outcome = {
        ...(await resolveRun(db, {
          runId: run.id,
          catalog: planCatalog(version),
          version,
          ...(previous ? { previous } : {}),
          scoring: config.scoring,
          ...(previousConfig ? { previousScoring: previousConfig.scoring } : {}),
          today,
          at: now(),
          checkpoint,
        })),
      };
      for (const warning of outcome.warnings) log.warn(warning);
      return outcome;
    });

    // Stage 6 — remediation: what became of the open pull requests, and the fixes this run was
    // asked for. On an installation that only reads it finds that out and does nothing.
    const remediated = await stage<RemediateResult>("remediate", () =>
      remediateRun(db, run, config, { checkpoint, pollMs: options.pollMs ?? 1_000, now, log, plan: planCatalog(version) }),
    );
    if (remediated.left !== undefined) log.warn("remediation left work under way", { reason: remediated.left });

    // Closing stage — health, the day's snapshot, and housekeeping.
    await stage("finalize", async () => {
      const health = {
        ...(await runHealth(db, run, plan, evaluated as { done: number; dead: number }, resolved)),
        remediation: remediated,
      };
      await updateRun(db, run.id, { health });
      // The snapshot of the run's day; a later run on the same day replaces it.
      const snapshot = await writeSnapshots(db, {
        day: today,
        timeZone: config.schedule.timezone,
        at: now(),
        dimensions: config.rollups.dimensions,
      });
      const pruned = await pruneEvaluations(db, new Date(now().getTime() - config.retention.evaluationDays * 86_400_000));
      const changeSets = await pruneChangeSets(db, new Date(now().getTime() - config.retention.changeSetDays * 86_400_000));
      const previews = await prunePreviews(db, new Date(now().getTime() - config.retention.previewDays * 86_400_000));
      return { evaluationsPruned: pruned, changeSetsPruned: changeSets, previewsPruned: previews, snapshot: { day: today, ...snapshot } };
    });

    await updateRun(db, run.id, { status: "completed", stage: null, finished_at: now(), error: null });
    await reload();
    log.info("run completed", { health: run.health });
    return run;
  } catch (error) {
    if (error instanceof RunInterrupted) throw error;
    if (error instanceof CatalogBuildError) {
      // Nothing was changed: the previous catalog stays active and the previous results stand.
      await updateRun(db, run.id, { status: "failed", finished_at: now(), error: error.message });
      if (run.kind === "preview") await failPreview(db, run, error.message, now());
      await reload();
      log.error("run failed", { stage: run.stage, error: error.message });
      return run;
    }
    throw error;
  }
}

/** The catalog version of the latest run that completed before this one: what this run's version is compared with. */
async function previousCatalogVersion(db: Db, runId: number): Promise<CatalogVersion | undefined> {
  const row = await db
    .selectFrom("run")
    .select("catalog_version_id")
    .where("status", "=", "completed")
    .where("kind", "<>", "preview")
    .where("id", "<", runId)
    .where("catalog_version_id", "is not", null)
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.catalog_version_id ? loadCatalogVersion(db, row.catalog_version_id) : undefined;
}

/** What a run did, for whoever has to judge whether it went well (SPEC §6.9). */
async function runHealth(
  db: Querier,
  run: RunRow,
  plan: PlanResult,
  jobs: { done: number; dead: number },
  resolved: ResolveResult,
): Promise<Record<string, unknown>> {
  const evaluations = await db
    .selectFrom("evaluation")
    .select(["status", (eb) => eb.fn.countAll<number>().as("count")])
    .where("run_id", "=", run.id)
    .groupBy("status")
    .execute();
  const errors = await sql<{ kind: string; count: number }>`
    select coalesce(error ->> 'kind', 'unknown') as kind, count(*)::int as count
    from evaluation where run_id = ${run.id} and status = 'error' group by 1 order by 1`.execute(db);
  const inconsistencies = await sql<{ recipe_id: string; count: number }>`
    select recipe_id, count(*)::int as count from evaluation where run_id = ${run.id} and inconsistent group by 1 order by 1`.execute(db);
  const confirmed = await sql<{ count: number }>`
    select coalesce(sum((job.result ->> 'confirmed')::int), 0)::int as count from job where job.run_id = ${run.id}`.execute(db);
  const requests = await sql<{ connection_id: string; kind: string; count: number }>`
    select job.connection_id, entry.key as kind, sum(entry.value::int)::int as count
    from job, jsonb_each_text(coalesce(job.result -> 'requests', '{}'::jsonb)) as entry
    where job.run_id = ${run.id} group by 1, 2 order by 1, 2`.execute(db);

  // Counted in maps: the names come from what jobs reported, and a name such as `__proto__`
  // must be a key like any other, not a way to the prototype of every object.
  const calls = new Map<string, Map<string, number>>();
  const add = (connection: string, kind: string, count: number) => {
    const entry = calls.get(connection) ?? new Map<string, number>();
    entry.set(kind, (entry.get(kind) ?? 0) + count);
    calls.set(connection, entry);
  };
  const inventory = (run.stages.inventory?.detail as { connections?: InventoryResult[] } | undefined)?.connections ?? [];
  for (const connection of inventory)
    for (const [kind, count] of Object.entries(connection.requests)) add(connection.connectionId, kind, count);
  for (const row of requests.rows) add(row.connection_id, row.kind, row.count);
  const apiCalls: Record<string, Record<string, number>> = Object.fromEntries(
    [...calls].map(([connection, entry]) => {
      const total = [...entry.values()].reduce((sum, count) => sum + count, 0);
      return [connection, { ...Object.fromEntries(entry), total }];
    }),
  );

  const durationsMs: Record<string, number> = {};
  for (const [name, record] of Object.entries(run.stages)) {
    if (record.finishedAt !== undefined) durationsMs[name] = new Date(record.finishedAt).getTime() - new Date(record.startedAt).getTime();
  }
  return {
    repositories: {
      inScope: plan.repositories,
      planned: plan.jobs,
      evaluated: jobs.done,
      failed: jobs.dead,
      carriedForward: plan.repositories - plan.jobs,
    },
    pairs: { total: plan.pairs, stale: plan.stale, carriedForward: plan.carriedForward, retired: resolved.retired },
    scores: { scored: resolved.scored, unscored: resolved.unscored },
    findings: { opened: resolved.findingsOpened, closed: resolved.findingsClosed, regressions: resolved.regressions },
    exemptions: resolved.exemptions,
    downloads: plan.downloads,
    // Evaluations that left a record, by what they found; and those of a full run that found what was stored, and left none.
    evaluations: Object.fromEntries(evaluations.map((row) => [row.status, Number(row.count)])),
    confirmed: confirmed.rows[0]?.count ?? 0,
    errors: Object.fromEntries(errors.rows.map((row) => [row.kind, row.count])),
    inconsistencies: inconsistencies.rows.map((row) => ({ recipeId: row.recipe_id, count: row.count })),
    suspendedRecipes: await suspendedRecipes(db, run.id),
    inventoryErrors: inventory
      .filter((connection) => connection.error !== undefined || connection.directoryError !== undefined)
      .map((connection) => ({ connectionId: connection.connectionId, error: connection.error ?? connection.directoryError })),
    apiCalls,
    durationsMs,
  };
}
