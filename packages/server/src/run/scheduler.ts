import { hostname } from "node:os";

import { type Configuration, configurationDocument } from "@lanterna-rubra/declarative";
import {
  acquireLease,
  createRun,
  createScheduledRun,
  getRun,
  hasOpenRun,
  lastScheduledFor,
  nextRun,
  releaseLease,
  type RunKind,
  updateRun,
} from "@lanterna-rubra/store";
import { Cron } from "croner";

import { OFF } from "../telemetry/index.ts";
import { countRun, emitRunSpan, executeRun, type PipelineDeps, RunInterrupted } from "./pipeline.ts";

export interface SchedulerOptions {
  id?: string;
  /** How often the scheduler looks for something to do. */
  tickMs?: number;
  /** How long leadership lasts without being renewed. */
  leaseMs?: number;
  pollMs?: number;
  /** After a failed first run, how long to wait before trying again. */
  retryMs?: number;
  now?: () => Date;
}

export const SCHEDULER_LEASE = "scheduler";
/** A run that keeps failing for reasons that are not its own is given up after this many tries. */
const MAX_RUN_FAILURES = 5;

/** The most recent moment at or before `now` at which the schedule fires. */
export function lastDue(schedule: Configuration["schedule"], now: Date): Date | undefined {
  const cron = new Cron(schedule.cron, { timezone: schedule.timezone, paused: true, mode: "5-part" });
  // One millisecond later, so that a moment that is exactly due counts.
  return cron.previousRuns(1, new Date(now.getTime() + 1))[0];
}

/**
 * The `scheduler` role: start runs when they are due and drive them through the pipeline.
 * Any number of schedulers may be started; one of them leads at a time, and another takes over
 * when the leader stops renewing its lease.
 */
export class Scheduler {
  readonly id: string;
  private readonly tickMs: number;
  private readonly leaseMs: number;
  private readonly now: () => Date;
  private stopping = false;
  private loop: Promise<void> | undefined;
  private readonly signal = { aborted: false };
  private readonly failures = new Map<number, number>();
  private leads = false;

  constructor(
    private readonly deps: PipelineDeps,
    private readonly options: SchedulerOptions = {},
  ) {
    this.id = options.id ?? `${hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.tickMs = options.tickMs ?? 5_000;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    this.loop = (async () => {
      while (!this.stopping) {
        try {
          await this.tick();
        } catch (error) {
          this.deps.log.error("scheduler tick failed", { scheduler: this.id, error: (error as Error).message });
        }
        for (let waited = 0; waited < this.tickMs && !this.stopping; waited += 100) await Bun.sleep(Math.min(100, this.tickMs));
      }
    })();
    this.deps.log.info("scheduler started", { scheduler: this.id });
  }

  /** Whether this scheduler held the lease when it last asked. */
  get leading(): boolean {
    return this.leads;
  }

  private lead(leading: boolean): boolean {
    this.leads = leading;
    (this.deps.telemetry ?? OFF).metrics.schedulerLeader.set({}, leading ? 1 : 0);
    return leading;
  }

  /** Stop after the step in progress. A run in progress stays as it is, to be continued by whoever leads next. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.signal.aborted = true;
    await this.loop;
    this.lead(false);
    await releaseLease(this.deps.db, SCHEDULER_LEASE, this.id).catch(() => {});
  }

  /** Disappear without a word, as a killed process does. For tests. */
  async kill(): Promise<void> {
    this.stopping = true;
    this.signal.aborted = true;
    await this.loop;
    this.lead(false);
  }

  /** One round: lead if possible, record what is due, and work on the next run until it ends. */
  async tick(): Promise<"standby" | "idle" | "ran"> {
    const { db, log } = this.deps;
    if (!this.lead(await acquireLease(db, SCHEDULER_LEASE, this.id, this.leaseMs))) return "standby";
    await this.schedule();
    const run = await nextRun(db);
    if (!run) return "idle";

    // Leadership is renewed for as long as the run is being driven, and the run is left alone
    // the moment it is lost.
    this.signal.aborted = this.stopping;
    const keeper = setInterval(
      () => {
        acquireLease(db, SCHEDULER_LEASE, this.id, this.leaseMs)
          .then((leading) => {
            if (!this.lead(leading)) this.signal.aborted = true;
          })
          .catch(() => {});
      },
      Math.max(100, this.leaseMs / 3),
    );
    try {
      const pipelineOptions: Parameters<typeof executeRun>[2] = { signal: this.signal, now: this.now };
      if (this.options.pollMs !== undefined) pipelineOptions.pollMs = this.options.pollMs;
      await executeRun(this.deps, run, pipelineOptions);
      this.failures.delete(run.id);
    } catch (error) {
      if (error instanceof RunInterrupted) {
        log.info("run left in place", { run: run.id, scheduler: this.id });
        return "ran";
      }
      // Not the run's own failure — the database went away, say. It is continued on the next
      // round, unless it keeps happening.
      const count = (this.failures.get(run.id) ?? 0) + 1;
      this.failures.set(run.id, count);
      log.error("run interrupted by an error", { run: run.id, attempt: count, error: (error as Error).message });
      if (count >= MAX_RUN_FAILURES) {
        await updateRun(db, run.id, {
          status: "failed",
          finished_at: this.now(),
          error: `Gave up after ${count} attempts: ${(error as Error).message}`,
        }).catch(() => {});
        this.failures.delete(run.id);
        const given = await getRun(db, run.id).catch(() => undefined);
        if (given?.status === "failed") {
          emitRunSpan((this.deps.telemetry ?? OFF).tracer, given);
          countRun(this.deps.telemetry ?? OFF, given);
        }
      }
    } finally {
      clearInterval(keeper);
    }
    return "ran";
  }

  /** The configuration of the newest catalog version, which is where the schedule lives. */
  private async configuration(): Promise<Configuration | undefined> {
    const row = await this.deps.db
      .selectFrom("catalog_version")
      .select("config")
      .where("preview", "=", false)
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? configurationDocument.parse(row.config) : undefined;
  }

  private async schedule(): Promise<void> {
    const { db, log } = this.deps;
    const now = this.now();
    const config = await this.configuration();
    if (!config) {
      // Nothing was ever built: this is a new installation. Start a first run without waiting
      // for the schedule, and try again every so often while it keeps failing.
      if (await hasOpenRun(db)) return;
      const last = await db.selectFrom("run").select(["finished_at", "created_at"]).orderBy("id", "desc").limit(1).executeTakeFirst();
      const since = last ? now.getTime() - (last.finished_at ?? last.created_at).getTime() : Number.POSITIVE_INFINITY;
      if (since >= (this.options.retryMs ?? 300_000)) await createRun(db, { kind: "full", trigger: "startup" });
      return;
    }

    const due = lastDue(config.schedule, now);
    if (!due) return;
    // Only moments after the installation's first run, and each of them once.
    const first = await db.selectFrom("run").select(["clock", "created_at"]).orderBy("id").limit(1).executeTakeFirst();
    const baseline = (await lastScheduledFor(db)) ?? first?.clock ?? first?.created_at ?? now;
    if (due.getTime() <= baseline.getTime()) return;

    if (await hasOpenRun(db)) {
      const skipped = await createScheduledRun(db, {
        kind: "incremental",
        scheduledFor: due,
        status: "skipped",
        error: "A run was still in progress when this one was due",
      });
      if (skipped) {
        log.warn("scheduled run skipped: another run is still in progress", { run: skipped.id, scheduledFor: due.toISOString() });
        countRun(this.deps.telemetry ?? OFF, skipped);
      }
      return;
    }
    const created = await createScheduledRun(db, { kind: await this.dueKind(config, now), scheduledFor: due });
    if (created) log.info("scheduled run created", { run: created.id, kind: created.kind, scheduledFor: due.toISOString() });
  }

  /** A scheduled run ignores fingerprints when the last one that did is old enough. */
  private async dueKind(config: Configuration, now: Date): Promise<RunKind> {
    const everyDays = config.schedule.fullRunEveryDays;
    if (everyDays <= 0) return "incremental";
    const lastFull = await this.deps.db
      .selectFrom("run")
      .select("started_at")
      .where("kind", "=", "full")
      .where("status", "=", "completed")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!lastFull?.started_at) return "full";
    // A little slack, so that a weekly full run does not drift by a day when a run starts late.
    return now.getTime() - lastFull.started_at.getTime() >= everyDays * 86_400_000 - 3_600_000 ? "full" : "incremental";
  }
}
