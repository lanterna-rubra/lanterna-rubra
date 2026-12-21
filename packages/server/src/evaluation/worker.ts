import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import {
  calendarDay,
  canCarryForward,
  changeSetDiff,
  changeSetHash,
  type ContentSource,
  type ContextTransport,
  createHost,
  describeChanges,
  DirectoryContent,
  type ErrorKind,
  mapTemplates,
  type Mask,
  maskValue,
  MemoryContent,
  type NormalizedSettings,
  ProviderError,
  RateLimitedError,
  type RecipeOutcome,
  redactOutcome,
  redactText,
  runInSandbox,
  type SandboxJob,
  type SandboxProcess,
  type SandboxRecipeSpec,
  type SandboxRunResult,
  secretMask,
  type Secrets,
  secretVariable,
  type Status,
  type TemplateSource,
  type TrustedRecipeInfo,
  verifyFix,
} from "@lanterna-rubra/core";
import { type Configuration, storedConfiguration } from "@lanterna-rubra/declarative";
import {
  buryJob,
  claimFix,
  claimJob,
  completeJob,
  effectiveMode,
  extendFixLease,
  extendLease,
  finishFix,
  type FixAttemptRow,
  getRun,
  heartbeat,
  type JobRow,
  loadCatalogVersion,
  loadStates,
  pauseConnection,
  recordRecipeStats,
  releaseFix,
  releaseJob,
  removeWorker,
  type ResultWrite,
  type RunRow,
  type StoredChange,
  suspendedRecipes,
  writePreviewResults,
  writeResults,
} from "@lanterna-rubra/store";

import {
  ALL_INPUTS,
  closureOf,
  dependentsOf,
  fingerprints,
  govern,
  type PlanCatalog,
  planCatalog,
  type PlanRecipe,
  repoInfoFromRow,
} from "../catalog/plan.ts";
import type { ConnectionRef, CoreDeps, ProviderKit, TokenBroker } from "../deps.ts";
import { changeSetLimits, fixBasis, whyNotFixable } from "../remediation/fixes.ts";
import { BrokerRefusedError, BrokerUnreachableError, PACED } from "../run/broker.ts";
import { OFF, type Span, SpanBuffer, stageContext, type Telemetry } from "../telemetry/index.ts";
import { ENGINE_VERSION } from "../version.ts";
import { type IsolationLevel, type SandboxLauncher, spawnSandbox, treeMemory, verifyIsolation } from "./isolation.ts";

export interface WorkerDeps extends CoreDeps {
  kit: ProviderKit;
  broker: TokenBroker;
}

export interface WorkerOptions {
  id?: string;
  /** Jobs evaluated at the same time. */
  concurrency?: number;
  isolation: IsolationLevel;
  /** How long a job stays this worker's without being renewed. */
  leaseMs?: number;
  /** How long to wait before asking again when there was no job. */
  pollMs?: number;
  heartbeatMs?: number;
  /** How long a job rests after no scheduler answered a request for its token. */
  schedulerRetryMs?: number;
  /**
   * How long a worker that is asked to stop goes on with what it holds. What has not ended by
   * then is given back with its attempt: whoever stops workers — an autoscaler, an upgrade —
   * gives them a time to go in, and a job must not pay for having been in the wrong hands.
   * Unset: as long as it takes.
   */
  stopMs?: number;
  /**
   * Secrets for recipes, by name. A recipe is handed the values of the ones it declares, when it
   * asks; they are kept out of everything this worker stores and logs.
   */
  secrets?: Secrets;
  /** Start sandbox processes some other way. For tests. */
  spawn?: () => SandboxProcess | Promise<SandboxProcess>;
  /** The time results are stamped with. The system clock, unless a test moves time. */
  now?: () => Date;
}

interface LoadedCatalog {
  plan: PlanCatalog;
  config: Configuration;
  trusted: Map<string, TrustedRecipeInfo>;
  /** What a fix renders: the templates the catalog version was built with. */
  templates: TemplateSource;
}

/** Why a job was put back to be taken again. */
type PutBack = "pace" | "budget" | "scheduler" | "content" | "sandbox" | "error" | "stopping";
/** How a job this worker took ended. */
type JobEnd = { outcome: "completed" | "given_up" } | { outcome: "put_back"; reason: PutBack };
/** Put-backs that say something went wrong: such a job's spans are exported whatever the ratio says. */
const FAILURES: ReadonlySet<PutBack> = new Set(["content", "sandbox", "error"]);
/** How generating a fix ended, and — where it was rejected — a word for why. */
type FixEnd = { outcome: "verified" | "dry_run" | "not_needed" | "failed" | "put_back" } | { outcome: "rejected"; reason: string };

/** The kinds of error there are. What a recipe process calls its error is not taken at its word where it becomes a label. */
const ERROR_KINDS: ReadonlySet<string> = new Set<ErrorKind>([
  "exception",
  "timeout",
  "invalid_result",
  "invalid_params",
  "provider",
  "infrastructure",
]);
/**
 * A stored recipe as the recipe process is given it. A catalog version built before 0.5 may
 * hold recipes of the standard catalog the product shipped then: they have no source, the
 * recipe process says so of each, and the next build of the catalog leaves them out.
 */
function sandboxSpec(recipe: PlanRecipe): SandboxRecipeSpec {
  const kind = recipe.stored.kind === "yaml" ? "yaml" : "code";
  return recipe.stored.source === undefined ? { id: recipe.id, kind } : { id: recipe.id, kind, source: recipe.stored.source };
}

const errorKind = (kind: string | undefined): string => (kind !== undefined && ERROR_KINDS.has(kind) ? kind : "exception");

/** Errors a recipe is responsible for. Only these count toward its circuit breaker. */
const RECIPE_ERRORS: ReadonlySet<ErrorKind> = new Set(["exception", "timeout", "invalid_result", "invalid_params"]);
const MB = 1024 * 1024;

const refOf = (connection: {
  id: string;
  provider: string;
  organization: string;
  project: string | null;
  api_url: string | null;
}): ConnectionRef => ({
  id: connection.id,
  provider: connection.provider,
  organization: connection.organization,
  project: connection.project,
  apiUrl: connection.api_url,
});

class LeaseLostError extends Error {}

/** How long a stop waits, after it gave back what was in hand, for the work on it to notice. */
const GIVEN_BACK_WAIT_MS = 5_000;

/**
 * The `worker` role: claim scan jobs, fetch the repository once per job, run the recipes in a
 * sandbox process, and store the results. A worker holds no long-lived credentials and no state
 * that matters: one that disappears mid-job simply lets its lease run out.
 */
export class Worker {
  readonly id: string;
  private readonly concurrency: number;
  private readonly leaseMs: number;
  private readonly pollMs: number;
  private readonly catalogs = new Map<number, Promise<LoadedCatalog>>();
  private readonly children = new Set<SandboxProcess>();
  private launcher: SandboxLauncher | undefined;
  private readonly secrets: Secrets;
  /** Removes the values of the secrets from a text. Undefined when this worker holds none. */
  private readonly mask: Mask | undefined;
  private readonly telemetry: Telemetry;
  private slots: Promise<void>[] = [];
  private stopping = false;
  private killed = false;
  /** The time to stop ran out, and what was in hand was given back: nothing more is said or written of it here. */
  private outOfTime = false;
  private readonly jobsInHand = new Set<number>();
  private readonly fixesInHand = new Set<number>();
  /** Aborted when the worker stops, so that nothing it is waiting for holds it back. */
  private readonly leaving = new AbortController();
  private active = 0;
  private beat: ReturnType<typeof setInterval> | undefined;
  /** Jobs this worker finished, for tests and logs. */
  completed = 0;
  /** Fixes this worker generated or gave a verdict on. */
  fixes = 0;

  constructor(
    private readonly deps: WorkerDeps,
    private readonly options: WorkerOptions,
  ) {
    this.id = options.id ?? `${hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.concurrency = Math.max(1, options.concurrency ?? 4);
    this.leaseMs = options.leaseMs ?? 60_000;
    this.pollMs = options.pollMs ?? 1_000;
    this.secrets = options.secrets ?? {};
    this.mask = Object.keys(this.secrets).length > 0 ? secretMask(Object.values(this.secrets)) : undefined;
    this.telemetry = deps.telemetry ?? OFF;
  }

  /** One step of a job or a fix, timed, and a span of its own under whatever is being worked on. */
  private async step<T>(name: "token" | "download" | "evaluate" | "generate" | "verify", body: (span: Span) => Promise<T>): Promise<T> {
    const began = performance.now();
    try {
      return await this.telemetry.tracer.span(name, {}, body);
    } finally {
      this.telemetry.metrics.jobStepSeconds.observe({ step: name }, (performance.now() - began) / 1000);
    }
  }

  /** What a sandbox run says of itself, on the span of the step that ran it: how many recipes, and which of them errored — not what they said. */
  private describeSandbox(span: Span, recipes: number, ran: SandboxRunResult): void {
    const { metrics } = this.telemetry;
    if (ran.ended) {
      metrics.recipeProcessesEnded.inc({ reason: "time" }, ran.ended.time);
      metrics.recipeProcessesEnded.inc({ reason: "memory" }, ran.ended.memory);
    }
    span.set({ "lr.recipes": recipes, "lr.sandbox.restarts": ran.restarts });
    for (const outcome of ran.outcomes) {
      if (outcome.status === "error")
        span.event("recipe error", { "lr.recipe": outcome.recipeId, "lr.error.kind": errorKind(outcome.error?.kind) });
    }
    if (ran.failure !== undefined) span.fail("the sandbox failed");
  }

  /** A job that was put aside for a limit: the seconds it waits, by whose limit it was. */
  private held(connection: string, error: RateLimitedError, delayMs: number): PutBack {
    const reason = error.resource === PACED ? "pace" : "budget";
    this.telemetry.metrics.providerWaitSeconds.inc({ connection, reason }, delayMs / 1000);
    return reason;
  }

  /** The secrets a recipe declares that this worker does not hold. */
  private missingSecrets(declared: readonly string[] | undefined): string[] {
    return (declared ?? []).filter((name) => !Object.hasOwn(this.secrets, name));
  }

  /**
   * What a sandbox run reports besides its outcomes, without the values of the secrets: a
   * recipe that was handed one may have printed it, and the last output of a process that
   * failed is quoted in the failure. The operations of a fix are left as they are — a change
   * that holds a value is refused whole, not rewritten.
   */
  private withoutSecrets(result: SandboxRunResult): SandboxRunResult {
    const mask = this.mask;
    if (mask === undefined) return result;
    const out: SandboxRunResult = { ...result };
    if (result.failure !== undefined) out.failure = mask(result.failure);
    if (result.fixFailure !== undefined) out.fixFailure = mask(result.fixFailure);
    if (result.fix !== undefined) {
      const { operations, ...rest } = result.fix;
      out.fix = { ...maskValue(rest, mask), ...(operations === undefined ? {} : { operations }) };
    }
    return out;
  }

  /**
   * Say what a recipe process can still reach of this user's, where it runs as this user. At the
   * `process` level on Linux a recipe process gives up the file system and the network by
   * itself; a kernel that does not let it is a fact the operator has to see, since nothing else
   * will tell them.
   */
  private reportHardening(): void {
    const hardening = this.launcher?.hardening;
    if (hardening === undefined) return;
    const fields = { worker: this.id, files: hardening.files.detail, network: hardening.network.detail, memory: hardening.closed.detail };
    if (hardening.files.done && hardening.network.done && hardening.closed.done) {
      this.deps.log.info("recipe processes open no file, start no program, open no connection, and are closed to each other", fields);
    } else if (process.platform === "linux" && this.options.isolation === "process") {
      // One line for each measure that is missing: each is a different thing left within reach.
      if (!hardening.files.done)
        this.deps.log.warn(
          "recipe processes can read the files this worker's user can read: the kernel did not let them give up the file system",
          fields,
        );
      if (!hardening.network.done)
        this.deps.log.warn("recipe processes can open network connections: the kernel did not let them give up the network", fields);
      if (!hardening.closed.done) this.deps.log.warn("recipe processes could not be closed to each other", fields);
    }
  }

  /** Check that sandbox processes can be started at the configured level, then begin claiming jobs. */
  async start(): Promise<void> {
    if (!this.options.spawn) {
      this.launcher = await verifyIsolation(this.options.isolation);
      // The memory limit is this worker measuring its recipe processes. Where it cannot, the
      // limit is not there, and nothing else would say so.
      if ((await treeMemory(process.pid)) === undefined)
        this.deps.log.warn("the memory of a recipe process cannot be measured here: execution.memoryLimitMb is not enforced", {
          worker: this.id,
        });
    }
    await mkdir(this.deps.workDir, { recursive: true });
    const beat = () =>
      heartbeat(this.deps.db, {
        id: this.id,
        hostname: hostname(),
        version: ENGINE_VERSION,
        isolation: this.options.isolation,
        concurrency: this.concurrency,
        active_jobs: this.active,
        started_at: this.startedAt,
      }).catch(() => {});
    await beat();
    this.beat = setInterval(beat, this.options.heartbeatMs ?? 15_000);
    this.slots = Array.from({ length: this.concurrency }, () => this.loop());
    this.deps.log.info("worker started", { worker: this.id, concurrency: this.concurrency, isolation: this.options.isolation });
    this.reportHardening();
  }

  private readonly startedAt = new Date();

  /**
   * Stop claiming, finish the jobs in flight — a job that is waiting for a token is given back —
   * and leave. With a time to stop in, what has not ended when it is over is given back too.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.leaving.abort();
    const idle = Promise.all(this.slots);
    if (this.options.stopMs === undefined) await idle;
    else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const inTime = await Promise.race([
        idle.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), this.options.stopMs);
        }),
      ]);
      clearTimeout(timer);
      if (!inTime) await this.giveBack();
    }
    clearInterval(this.beat);
    await removeWorker(this.deps.db, this.id).catch(() => {});
    this.deps.log.info("worker stopped", { worker: this.id, completed: this.completed });
  }

  /**
   * Give back what is still in hand, each with the attempt it was taken with, and end the
   * recipe processes that work on it. Whatever those were part of then finds that the job is
   * no longer this worker's, as it would had another worker taken it over.
   */
  private async giveBack(): Promise<void> {
    this.outOfTime = true;
    const jobs = [...this.jobsInHand];
    const fixes = [...this.fixesInHand];
    const error = "The worker was stopped before this ended; it was given back";
    await Promise.all([
      ...jobs.map((id) => releaseJob(this.deps.db, id, this.id, { delayMs: 0, error, refund: true }).catch(() => {})),
      ...fixes.map((id) => releaseFix(this.deps.db, id, this.id, { delayMs: 0, error, refund: true }).catch(() => {})),
    ]);
    for (const child of this.children) child.kill();
    this.deps.log.warn("the time to stop ran out: what was still in hand was given back", {
      worker: this.id,
      jobs: jobs.length,
      fixes: fixes.length,
    });
    // A recipe process that was ended is noticed at once. A download is not, and is left behind.
    await Promise.race([Promise.all(this.slots), Bun.sleep(GIVEN_BACK_WAIT_MS)]);
  }

  /**
   * Disappear the way a killed process does: nothing in flight is finished, released or
   * written. For tests of what the rest of the system does about it.
   */
  async kill(): Promise<void> {
    this.killed = true;
    this.stopping = true;
    this.leaving.abort();
    clearInterval(this.beat);
    for (const child of this.children) child.kill();
    await Promise.all(this.slots);
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      let job: JobRow | undefined;
      let fix: FixAttemptRow | undefined;
      try {
        // A fix is one repository and somebody is waiting for it: it does not queue behind a night's scan.
        fix = await claimFix(this.deps.db, this.id, this.leaseMs);
        if (!fix) job = await claimJob(this.deps.db, this.id, this.leaseMs);
      } catch (error) {
        // The database being away for a moment is not a reason to stop.
        this.deps.log.warn("could not ask for a job", { worker: this.id, error: (error as Error).message });
      }
      if (fix) {
        this.active++;
        this.fixesInHand.add(fix.id);
        try {
          await this.processFix(fix);
        } catch (error) {
          if (this.killed || this.outOfTime || error instanceof LeaseLostError || error instanceof BrokerRefusedError) continue;
          this.deps.log.error("fix failed unexpectedly", { worker: this.id, fix: fix.id, error: (error as Error).message });
          await releaseFix(this.deps.db, fix.id, this.id, { delayMs: this.backoff(fix.attempts), error: (error as Error).message }).catch(
            () => {},
          );
        } finally {
          this.active--;
          this.fixesInHand.delete(fix.id);
        }
        continue;
      }
      if (!job) {
        await Bun.sleep(this.pollMs * (0.75 + Math.random() * 0.5));
        continue;
      }
      this.active++;
      this.jobsInHand.add(job.id);
      try {
        await this.process(job);
      } catch (error) {
        if (this.killed || this.outOfTime || error instanceof LeaseLostError || error instanceof BrokerRefusedError) continue;
        // Whatever went wrong here is ours, not the recipe's: give the job back and let it be retried.
        this.deps.log.error("job failed unexpectedly", { worker: this.id, job: job.id, run: job.run_id, error: (error as Error).message });
        await releaseJob(this.deps.db, job.id, this.id, { delayMs: this.backoff(job.attempts), error: (error as Error).message }).catch(
          () => {},
        );
      } finally {
        this.active--;
        this.jobsInHand.delete(job.id);
      }
    }
  }

  private backoff(attempt: number): number {
    return Math.min(60_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  }

  /** How long a job rests after no scheduler answered for it. Spread, so that workers do not return together. */
  private schedulerDelay(): number {
    return this.stopping ? 0 : (this.options.schedulerRetryMs ?? 15_000) * (0.75 + Math.random() * 0.5);
  }

  private catalog(id: number): Promise<LoadedCatalog> {
    let loaded = this.catalogs.get(id);
    if (!loaded) {
      loaded = (async () => {
        const version = await loadCatalogVersion(this.deps.db, id);
        if (!version) throw new Error(`Catalog version ${id} does not exist`);
        const plan = planCatalog(version);
        const trusted = new Map<string, TrustedRecipeInfo>();
        for (const recipe of plan.recipes) {
          const info: TrustedRecipeInfo = {
            version: recipe.manifest.version,
            title: recipe.manifest.title,
            severity: recipe.manifest.severity,
            fixAvailable: recipe.manifest.hasFix,
          };
          if (recipe.manifest.category !== undefined) info.category = recipe.manifest.category;
          if (recipe.manifest.docsUrl !== undefined) info.docsUrl = recipe.manifest.docsUrl;
          trusted.set(recipe.id, info);
        }
        const templates = mapTemplates(version.templates);
        return { plan, config: storedConfiguration(version.config), trusted, templates };
      })();
      this.catalogs.set(id, loaded);
      loaded.catch(() => this.catalogs.delete(id));
      // A worker sees one catalog version per run; a couple are kept for the hand-over between runs.
      for (const key of [...this.catalogs.keys()].slice(0, -3)) this.catalogs.delete(key);
    }
    return loaded;
  }

  /**
   * One job, measured: how it ended and how long it took — and, where traces are on, its spans.
   * Those are kept here until the job ends, and sent if the job is one of the share that is
   * always sent, was started before, or went wrong: a night of ten thousand jobs that went
   * well is not ten thousand traces' worth of news.
   */
  private async process(job: JobRow): Promise<void> {
    const { metrics, tracer, jobRatio } = this.telemetry;
    const began = performance.now();
    metrics.jobsStarted.inc({ kind: job.attempts > 1 ? "retry" : "first" });
    const sampled = job.attempts > 1 || Math.random() < jobRatio;
    const buffer = new SpanBuffer();
    let span = tracer.none;
    let end: JobEnd | undefined;
    let failure: string | undefined;
    try {
      const run = await getRun(this.deps.db, job.run_id);
      const parent = run && tracer.enabled ? stageContext(run, "evaluate") : undefined;
      if (parent)
        span = tracer.start("job", {
          parent: { ...parent, sampled },
          sink: buffer,
          attributes: { "lr.run.id": job.run_id, "lr.job.id": job.id, "lr.job.attempt": job.attempts, "lr.connection": job.connection_id },
        });
      const scope = span;
      end = await tracer.run(scope, () => this.evaluateJob(job, run, scope));
    } catch (error) {
      // Lost to another worker, or this worker is going: nothing is said of the job here. Anything else puts it back.
      if (!(this.killed || this.outOfTime || error instanceof LeaseLostError || error instanceof BrokerRefusedError)) {
        end = { outcome: "put_back", reason: "error" };
        failure = (error as Error).message;
      }
      throw error;
    } finally {
      // Given back when the time to stop ran out, whatever the work on it made of losing its recipe processes.
      if (this.outOfTime && end?.outcome !== "completed" && end?.outcome !== "given_up") end = { outcome: "put_back", reason: "stopping" };
      const outcome = end?.outcome ?? "lost";
      metrics.jobsEnded.inc({ outcome });
      if (end?.outcome === "put_back") metrics.jobsPutBack.inc({ reason: end.reason });
      metrics.jobSeconds.observe({}, (performance.now() - began) / 1000);
      const failed = end?.outcome === "given_up" || (end?.outcome === "put_back" && FAILURES.has(end.reason));
      span.set({ "lr.job.outcome": outcome, ...(end?.outcome === "put_back" ? { "lr.job.put_back": end.reason } : {}) });
      if (failed) span.fail(failure ?? (end?.outcome === "given_up" ? "the job was given up" : "the job was put back"));
      span.end();
      if (tracer.exporter && (sampled || failed)) buffer.flushTo(tracer.exporter);
      else buffer.discard();
      metrics.spansDropped.inc({ reason: "queue_full" }, buffer.dropped);
    }
  }

  private async evaluateJob(job: JobRow, run: RunRow | undefined, span: Span): Promise<JobEnd> {
    const { db } = this.deps;
    const { metrics } = this.telemetry;
    const log = this.deps.log.child({ worker: this.id, run: job.run_id, job: job.id });
    if (!run || run.catalog_version_id === null || run.clock === null) throw new Error(`Run ${job.run_id} has no catalog version yet`);
    const { plan, config, trusted } = await this.catalog(run.catalog_version_id);
    const limits = config.execution;
    const repository = await db.selectFrom("repository").selectAll().where("id", "=", job.repository_id).executeTakeFirst();
    const connection = await db.selectFrom("connection").selectAll().where("id", "=", job.connection_id).executeTakeFirst();
    if (!repository || !connection || repository.deleted_at !== null) {
      await completeJob(db, job.id, this.id, { skipped: "the repository is no longer in the inventory" });
      return { outcome: "completed" };
    }
    const jobLog = log.child({ repository: repository.full_name });
    span.set({ "lr.repository": repository.full_name });
    const headSha = job.payload.headSha;
    // The same resolution the planner made: which recipes are evaluated here, with which parameters.
    const repo = repoInfoFromRow(connection.provider, repository, headSha);
    const resolved = plan.resolve(repo);
    const exemptions = plan.exemptionIndex.for(repo, calendarDay(run.clock, config.schedule.timezone));
    const current = fingerprints(
      plan,
      { headSha, settingsHash: repository.settings_hash, directoryHash: connection.directory_hash, clock: run.clock },
      repository.descriptor_hash,
      resolved,
    );
    // A preview asks nothing of what is stored and leaves it as it is.
    const previewId = run.kind === "preview" ? run.params.previewId : undefined;
    const stored =
      (previewId === undefined ? (await loadStates(db, [repository.id])).get(repository.id) : undefined) ??
      new Map<string, { fingerprint: string; status: string }>();

    // A suspended recipe is left alone for the rest of the run, and so is whatever is built on it.
    const suspended = dependentsOf(plan, await suspendedRecipes(db, run.id));
    const requested = job.payload.recipes === "all" ? resolved.ids : job.payload.recipes.filter((id) => resolved.members.has(id));
    let stale = requested.filter((id) => !suspended.has(id));

    const write = (recipeId: string, fields: Omit<ResultWrite, "recipeId" | "recipeDigest" | "fingerprint" | "governed">): ResultWrite => ({
      recipeId,
      recipeDigest: plan.byId.get(recipeId)?.digest ?? "",
      fingerprint: current.get(recipeId) ?? "",
      // What counts is stored with what was found, so that an exempted pair does not look
      // failing between this write and the effective-status stage.
      governed: govern(plan, resolved, exemptions, config.scoring, recipeId, fields.status as Status),
      ...fields,
    });
    const failed = (recipeId: string, kind: ErrorKind, message: string) =>
      write(recipeId, { status: "error", evidence: [], error: { kind, message: redactText(message, this.mask) }, durationMs: 0 });

    const writes: ResultWrite[] = [];
    const stats = new Map<string, { evaluated: number; errors: number }>();
    const requests: Record<string, number> = {};
    /** Set when the job is given up for the run rather than completed. */
    let buried: string | undefined;

    // Renew the lease for as long as the job is being worked on.
    let leaseLost = false;
    const keeper = setInterval(
      () => {
        extendLease(db, job.id, this.id, this.leaseMs)
          .then((held) => {
            if (!held) leaseLost = true;
          })
          .catch(() => {});
      },
      Math.max(250, this.leaseMs / 3),
    );

    let workspace: string | undefined;
    const mine = new Set<SandboxProcess>();
    try {
      if (job.attempts > limits.maxAttempts) {
        // It was started that many times and never came back: whatever it does to a worker, stop.
        buried = `The job was started ${job.attempts - 1} times without finishing`;
        for (const id of stale) writes.push(failed(id, "infrastructure", `${buried}; it was given up for this run`));
        stale = [];
      } else if (limits.isolation === "sandbox" && this.options.isolation !== "sandbox") {
        // The control repo sets the least isolation its recipes may run at. Fail closed.
        buried = `The control repo requires isolation level "sandbox" (execution.isolation); this worker runs at "${this.options.isolation}"`;
        for (const id of stale) writes.push(failed(id, "infrastructure", buried));
        stale = [];
      }

      let content: ContentSource = new MemoryContent({});
      if (headSha !== null && stale.some((id) => plan.needsContent.has(id))) {
        try {
          const token = await this.step("token", () =>
            this.deps.broker.tokenFor({ id: job.id, workerId: this.id, signal: this.leaving.signal }),
          );
          const counted = this.deps.kit.contentRequests?.(refOf(connection)) ?? { token: 1, "content.archive": 1 };
          if (counted.token !== undefined) requests.token = counted.token;
          const directory = await mkdtemp(join(this.deps.workDir, `job-${job.id}-`));
          workspace = directory;
          for (const [kind, count] of Object.entries(counted)) if (kind !== "token") requests[kind] = count;
          const materialized = await this.step("download", async (step) => {
            const written = await this.deps.kit.fetchContent(refOf(connection), {
              fullName: repository.full_name,
              sha: headSha,
              directory,
              token: token.token,
              limits: { maxBytes: limits.maxArchiveMb * MB },
            });
            step.set({ "lr.download.bytes": written.bytes, "lr.download.files": written.files });
            return written;
          });
          metrics.downloadBytes.inc({}, materialized.bytes);
          if (materialized.skipped.length > 0) jobLog.debug("archive entries were not written", { skipped: materialized.skipped.length });
          content = new DirectoryContent(workspace, { enumerate: "walk" });
        } catch (error) {
          if (error instanceof BrokerRefusedError) throw error;
          if (error instanceof BrokerUnreachableError) {
            // No scheduler answered. That says nothing about the job: it waits, and keeps its attempts.
            await releaseJob(db, job.id, this.id, { delayMs: this.schedulerDelay(), error: error.message, refund: true });
            if (!this.stopping) jobLog.warn("the scheduler could not be reached for a token; the job waits", { error: error.message });
            return { outcome: "put_back", reason: "scheduler" };
          }
          if (error instanceof RateLimitedError) {
            // Nobody's fault: put the job aside until the limit resets, and hold back the others too.
            await pauseConnection(db, connection.id, error.resetAt);
            const delayMs = Math.max(1_000, error.resetAt.getTime() - Date.now());
            await releaseJob(db, job.id, this.id, { delayMs, error: error.message, refund: true });
            const detail = { connection: connection.id, until: error.resetAt.toISOString() };
            // The server holding itself back is the plan working; the provider saying no is news.
            if (error.resource === PACED) jobLog.debug("the connection's budget for this minute is spent; the job waits", detail);
            else jobLog.warn("rate limit reached; the connection is paused", detail);
            return { outcome: "put_back", reason: this.held(connection.id, error, delayMs) };
          }
          const message = (error as Error).message;
          const transient = !(error instanceof ProviderError) || error.transient;
          if (transient && job.attempts < limits.maxAttempts) {
            await releaseJob(db, job.id, this.id, { delayMs: this.backoff(job.attempts), error: message });
            jobLog.warn("content could not be fetched; the job will be retried", { attempt: job.attempts, error: message });
            return { outcome: "put_back", reason: "content" };
          }
          // The repository cannot be had. That is the provider's failure, not any recipe's:
          // recipes that read content get an error saying so, and the others are still evaluated.
          buried = `The content of ${repository.full_name}@${headSha} could not be fetched: ${message}`;
          for (const id of stale.filter((candidate) => plan.needsContent.has(candidate))) writes.push(failed(id, "provider", buried));
          stale = stale.filter((id) => !plan.needsContent.has(id));
          jobLog.warn("content could not be fetched; the repository is given up for this run", { error: message });
        }
      }

      const evaluate = closureOf(plan, stale);
      if (evaluate.length > 0) {
        const transports = new Map<string, ContextTransport>();
        const sandboxJob: SandboxJob = {
          repo,
          recipes: evaluate.map(sandboxSpec),
          select: evaluate.map((recipe) => recipe.id),
          params: resolved.params,
          known: {},
          now: run.clock.toISOString(),
          timeoutMs: limits.recipeTimeoutSeconds * 1000,
          inputs: ALL_INPUTS,
          // Names, and of what these recipes declare alone.
          secrets: [...new Set(evaluate.flatMap((recipe) => recipe.manifest.secrets ?? []))].filter((name) =>
            Object.hasOwn(this.secrets, name),
          ),
        };
        const ran = await this.step("evaluate", async (step) => {
          const done = await runInSandbox({
            job: sandboxJob,
            spawn: async () => {
              if (leaseLost || this.killed || this.outOfTime) throw new LeaseLostError("the job is no longer this worker's");
              const child = this.options.spawn ? await this.options.spawn() : spawnSandbox(this.launcher as SandboxLauncher);
              this.children.add(child);
              mine.add(child);
              return child;
            },
            transportFor: (recipeId) => {
              let transport = transports.get(recipeId);
              if (!transport) {
                // The trusted side of the recipe's context: the snapshots the fingerprint was
                // computed from, and requests only to the hosts the recipe declared.
                transport = createHost({
                  content,
                  settings: repository.settings as unknown as NormalizedSettings,
                  ...(connection.directory ? { org: connection.directory } : {}),
                  network: plan.byId.get(recipeId)?.manifest.network ?? [],
                  networkEnabled: true,
                  // A recipe is handed what the catalog says it declares, whatever the process claims.
                  secrets: { declared: plan.byId.get(recipeId)?.manifest.secrets ?? [], values: this.secrets },
                });
                transports.set(recipeId, transport);
              }
              return transport;
            },
            recipes: trusted,
            // The sandbox enforces the limit itself; the worker steps in when it cannot.
            recipeTimeoutMs: limits.recipeTimeoutSeconds * 1000 + 2_000,
            jobTimeoutMs: limits.jobTimeoutSeconds * 1000,
            memoryLimitBytes: limits.memoryLimitMb * MB,
          });
          this.describeSandbox(step, evaluate.length, done);
          return done;
        });
        const result = this.withoutSecrets(ran);
        if (this.killed || this.outOfTime || leaseLost) throw new LeaseLostError();

        if (result.failure !== undefined && job.attempts < limits.maxAttempts) {
          await releaseJob(db, job.id, this.id, { delayMs: this.backoff(job.attempts), error: result.failure });
          jobLog.warn("the sandbox failed; the job will be retried", { attempt: job.attempts, error: result.failure });
          return { outcome: "put_back", reason: "sandbox" };
        }
        if (result.failure !== undefined) buried = result.failure;

        const reported = new Map(result.outcomes.map((outcome) => [outcome.recipeId, outcome]));
        const skipped = new Map(result.skipped.map((item) => [item.recipeId, item]));
        for (const recipe of evaluate) {
          const raw = reported.get(recipe.id);
          if (!raw) {
            // From what this worker knows itself: what the process says of secrets counts for nothing.
            const unset = this.missingSecrets(recipe.manifest.secrets);
            const why =
              result.failure ??
              (unset.length > 0
                ? `It was not evaluated: ${unset.length > 1 ? "secrets it declares are" : "a secret it declares is"} not set for the workers (${unset.map(secretVariable).join(", ")})`
                : skipped.has(recipe.id)
                  ? `It was not evaluated: ${skipped.get(recipe.id)?.reason}`
                  : `The job's time limit of ${limits.jobTimeoutSeconds} s was reached before it was evaluated`);
            writes.push(failed(recipe.id, "infrastructure", why));
            continue;
          }
          const outcome: RecipeOutcome = redactOutcome(raw, this.mask);
          const before = stored.get(recipe.id);
          const fields: Omit<ResultWrite, "recipeId" | "recipeDigest" | "fingerprint"> = {
            status: outcome.status,
            evidence: outcome.evidence,
            durationMs: outcome.durationMs,
            // The stored result claimed to still stand, and a fresh evaluation says otherwise.
            inconsistent: canCarryForward(before, current.get(recipe.id) ?? "") && before?.status !== outcome.status,
          };
          if (outcome.message !== undefined) fields.message = outcome.message;
          if (outcome.evidenceTruncated) fields.evidenceTruncated = true;
          if (outcome.blockedBy !== undefined) fields.blockedBy = outcome.blockedBy;
          if (outcome.error !== undefined) fields.error = outcome.error;
          if (outcome.logs.length > 0) fields.logs = outcome.logs;
          // A full run looks at everything again, and nearly everything is as it was. Such a
          // result is a confirmation: it moves the time the result was last verified, and
          // leaves no record of its own (S16).
          if (
            run.kind === "full" &&
            canCarryForward(before, current.get(recipe.id) ?? "") &&
            before?.status === outcome.status &&
            outcome.error === undefined &&
            outcome.logs.length === 0
          )
            fields.confirmed = true;
          writes.push(write(recipe.id, fields));
          stats.set(recipe.id, {
            evaluated: 1,
            errors: outcome.status === "error" && outcome.error !== undefined && RECIPE_ERRORS.has(outcome.error.kind) ? 1 : 0,
          });
          if (fields.inconsistent)
            jobLog.warn("cache inconsistency: a carried-forward result does not match its re-evaluation", {
              recipe: recipe.id,
              stored: before?.status,
              evaluated: outcome.status,
            });
        }
      }

      if (this.killed || this.outOfTime || leaseLost) throw new LeaseLostError();
      const summary = {
        evaluated: stats.size,
        errors: writes.filter((item) => item.status === "error").length,
        inconsistent: writes.filter((item) => item.inconsistent).length,
        confirmed: writes.filter((item) => item.confirmed).length,
        requests,
      };
      // The results and the job's fate are one fact: stored together or not at all.
      const suspendedNow = await db.transaction().execute(async (tx) => {
        const held = buried === undefined ? await completeJob(tx, job.id, this.id, summary) : await buryJob(tx, job.id, this.id, buried);
        if (!held) throw new LeaseLostError();
        if (previewId !== undefined) {
          // Kept with the preview, and nowhere a status, a finding or a score is computed from.
          await writePreviewResults(tx, {
            previewId,
            repositoryId: repository.id,
            results: writes
              .filter((item) => requested.includes(item.recipeId))
              .map((item) => ({ recipeId: item.recipeId, status: item.status, message: item.message ?? item.error?.message ?? null })),
          });
          return [];
        }
        await writeResults(tx, {
          runId: run.id,
          jobId: job.id,
          repositoryId: repository.id,
          headSha,
          at: this.options.now?.() ?? new Date(),
          results: writes,
        });
        return recordRecipeStats(tx, run.id, stats, config.circuitBreaker);
      });
      this.completed++;
      // What was stored is what is counted: an evaluation by recipe and by what it found, and an error by its kind.
      for (const item of writes) {
        metrics.recipeSeconds.observe({ recipe: item.recipeId, status: item.status }, (item.durationMs ?? 0) / 1000);
        if (item.status === "error") metrics.recipeErrors.inc({ recipe: item.recipeId, kind: errorKind(item.error?.kind) });
      }
      for (const recipeId of suspendedNow) {
        jobLog.warn("recipe suspended for the rest of the run: it errors too often", {
          recipe: recipeId,
          threshold: config.circuitBreaker.errorRatio,
        });
      }
      jobLog.debug("job finished", summary);
      return { outcome: buried === undefined ? "completed" : "given_up" };
    } finally {
      clearInterval(keeper);
      for (const child of mine) {
        child.kill();
        this.children.delete(child);
      }
      if (workspace !== undefined) await rm(workspace, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Generate one fix: fetch the repository at its head, run the check and — only if it still
   * fails — the recipe's fix in a sandbox, and decide here, outside the sandbox, whether what
   * came back may be used. Nothing is written anywhere but the attempt's own row; a worker
   * holds a token that reads, and delivery is somebody else's.
   */
  private async processFix(attempt: FixAttemptRow): Promise<void> {
    const { metrics, tracer } = this.telemetry;
    let span = tracer.none;
    let end: FixEnd | undefined;
    try {
      const run = attempt.run_id === null ? undefined : await getRun(this.deps.db, attempt.run_id);
      // A fix is one repository and somebody asked for it: its spans are always sent, under the stage that carries it.
      const parent = run && tracer.enabled ? stageContext(run, "remediate") : undefined;
      if (parent)
        span = tracer.start("fix generate", {
          parent,
          attributes: {
            "lr.run.id": attempt.run_id,
            "lr.fix.id": attempt.id,
            "lr.recipe": attempt.recipe_id,
            "lr.connection": attempt.connection_id,
          },
        });
      const scope = span;
      end = await tracer.run(scope, () => this.generateFix(attempt, run));
    } catch (error) {
      if (!(this.killed || this.outOfTime || error instanceof LeaseLostError || error instanceof BrokerRefusedError)) {
        end = { outcome: "put_back" };
        span.fail((error as Error).message);
      }
      throw error;
    } finally {
      if (this.outOfTime && (end === undefined || end.outcome === "failed")) end = { outcome: "put_back" };
      if (end) metrics.fixesGenerated.inc({ outcome: end.outcome });
      if (end?.outcome === "rejected") metrics.fixRejections.inc({ reason: end.reason });
      span.set({ "lr.fix.outcome": end?.outcome ?? "lost", ...(end?.outcome === "rejected" ? { "lr.fix.rejection": end.reason } : {}) });
      span.end();
    }
  }

  private async generateFix(attempt: FixAttemptRow, run: RunRow | undefined): Promise<FixEnd> {
    const { db } = this.deps;
    const recipeId = attempt.recipe_id;
    const log = this.deps.log.child({ worker: this.id, fix: attempt.id, recipe: recipeId });
    const now = () => this.options.now?.() ?? new Date();
    const end = async (
      state: "rejected" | "not_needed" | "failed",
      reason: string,
      extra: { catalogVersionId?: number; baseSha?: string | null; recipeDigest?: string; fixBasis?: string } = {},
      /** For a rejection: a word for why, of a handful — the reason itself is a sentence, and counted nowhere. */
      why = "not_verified",
    ): Promise<FixEnd> => {
      const done = await finishFix(
        db,
        attempt.id,
        this.id,
        { state, cause: `generation ended: ${state}`, reason: redactText(reason, this.mask), ...extra },
        now(),
      );
      if (!done) throw new LeaseLostError();
      this.fixes++;
      log.info("fix not produced", { state, reason });
      return state === "rejected" ? { outcome: "rejected", reason: why } : { outcome: state };
    };

    if (!run || run.catalog_version_id === null || run.clock === null)
      return end("failed", "The run that was to carry this fix has no catalog version.");
    const catalogVersionId = run.catalog_version_id;
    const { plan, config, trusted, templates } = await this.catalog(catalogVersionId);
    const limits = config.execution;
    const repository = await db.selectFrom("repository").selectAll().where("id", "=", attempt.repository_id).executeTakeFirst();
    const connection = await db.selectFrom("connection").selectAll().where("id", "=", attempt.connection_id).executeTakeFirst();
    if (!repository || !connection || repository.deleted_at !== null)
      return end("failed", "The repository is no longer in the inventory.", { catalogVersionId });
    const headSha = repository.head_sha;
    const known: { catalogVersionId: number; baseSha: string | null; recipeDigest?: string; fixBasis?: string } = {
      catalogVersionId,
      baseSha: headSha,
    };
    if (headSha === null) return end("failed", "The repository has no commits: there is nothing to open a pull request against.", known);
    if (repository.archived) return end("failed", "The repository is archived: it cannot be written to.", known);
    if (attempt.attempts > limits.maxAttempts)
      return end("failed", `Generating the fix was started ${attempt.attempts - 1} times without finishing; it was given up.`, known);
    if (limits.isolation === "sandbox" && this.options.isolation !== "sandbox")
      return end(
        "failed",
        `The control repo requires isolation level "sandbox" (execution.isolation); this worker runs at "${this.options.isolation}".`,
        known,
      );

    const repo = repoInfoFromRow(connection.provider, repository, headSha);
    const resolved = plan.resolve(repo);
    const refusal = whyNotFixable(plan, resolved, recipeId);
    if (refusal) return end("failed", refusal.reason, known);
    Object.assign(known, { recipeDigest: plan.byId.get(recipeId)?.digest ?? "", fixBasis: fixBasis(plan, resolved, recipeId) });

    let leaseLost = false;
    const keeper = setInterval(
      () => {
        extendFixLease(db, attempt.id, this.id, this.leaseMs)
          .then((held) => {
            if (!held) leaseLost = true;
          })
          .catch(() => {});
      },
      Math.max(250, this.leaseMs / 3),
    );
    let workspace: string | undefined;
    const mine = new Set<SandboxProcess>();
    try {
      let executables: ReadonlySet<string> = new Set();
      let unwritten = new Map<string, string>();
      let content: ContentSource;
      try {
        const token = await this.step("token", () =>
          this.deps.broker.tokenFor({ id: attempt.id, workerId: this.id, kind: "fix", signal: this.leaving.signal }),
        );
        const directory = await mkdtemp(join(this.deps.workDir, `fix-${attempt.id}-`));
        workspace = directory;
        const materialized = await this.step("download", () =>
          this.deps.kit.fetchContent(refOf(connection), {
            fullName: repository.full_name,
            sha: headSha,
            directory,
            token: token.token,
            limits: { maxBytes: limits.maxArchiveMb * MB },
          }),
        );
        this.telemetry.metrics.downloadBytes.inc({}, materialized.bytes);
        executables = new Set(materialized.executables ?? []);
        unwritten = new Map(materialized.skipped.map((entry) => [entry.path, entry.reason]));
        content = new DirectoryContent(workspace, { enumerate: "walk" });
      } catch (error) {
        if (error instanceof BrokerRefusedError) throw error;
        if (error instanceof BrokerUnreachableError) {
          await releaseFix(db, attempt.id, this.id, { delayMs: this.schedulerDelay(), error: error.message, refund: true });
          if (!this.stopping) log.warn("the scheduler could not be reached for a token; the fix waits", { error: error.message });
          return { outcome: "put_back" };
        }
        if (error instanceof RateLimitedError) {
          await pauseConnection(db, connection.id, error.resetAt);
          const delayMs = Math.max(1_000, error.resetAt.getTime() - Date.now());
          await releaseFix(db, attempt.id, this.id, { delayMs, error: error.message, refund: true });
          this.held(connection.id, error, delayMs);
          return { outcome: "put_back" };
        }
        const message = (error as Error).message;
        if ((!(error instanceof ProviderError) || error.transient) && attempt.attempts < limits.maxAttempts) {
          await releaseFix(db, attempt.id, this.id, { delayMs: this.backoff(attempt.attempts), error: message });
          log.warn("content could not be fetched; the fix will be tried again", { attempt: attempt.attempts, error: message });
          return { outcome: "put_back" };
        }
        return end("failed", `The content of ${repository.full_name}@${headSha} could not be fetched: ${message}`, known);
      }

      const recipes = closureOf(plan, [recipeId]);
      const sandbox = async (over: ContentSource, fix: boolean) => {
        const transports = new Map<string, ContextTransport>();
        const job: SandboxJob = {
          repo,
          recipes: recipes.map(sandboxSpec),
          // Verifying asks about the recipe and everything it is built on: a fix may not break either.
          select: fix ? [recipeId] : recipes.map((recipe) => recipe.id),
          params: resolved.params,
          known: {},
          now: (run.clock as Date).toISOString(),
          timeoutMs: limits.recipeTimeoutSeconds * 1000,
          inputs: ALL_INPUTS,
          secrets: [...new Set(recipes.flatMap((recipe) => recipe.manifest.secrets ?? []))].filter((name) =>
            Object.hasOwn(this.secrets, name),
          ),
          ...(fix ? { fix: recipeId } : {}),
        };
        // The fix is run once to be made, and once more — over what it made — to be believed.
        const ran = await this.step(fix ? "generate" : "verify", async (step) => {
          const done = await runInSandbox({
            job,
            spawn: async () => {
              if (leaseLost || this.killed || this.outOfTime) throw new LeaseLostError("the fix is no longer this worker's");
              const child = this.options.spawn ? await this.options.spawn() : spawnSandbox(this.launcher as SandboxLauncher);
              this.children.add(child);
              mine.add(child);
              return child;
            },
            transportFor: (id) => {
              let transport = transports.get(id);
              if (!transport) {
                transport = createHost({
                  content: over,
                  settings: repository.settings as unknown as NormalizedSettings,
                  ...(connection.directory ? { org: connection.directory } : {}),
                  network: plan.byId.get(id)?.manifest.network ?? [],
                  networkEnabled: true,
                  templates,
                  secrets: { declared: plan.byId.get(id)?.manifest.secrets ?? [], values: this.secrets },
                });
                transports.set(id, transport);
              }
              return transport;
            },
            recipes: trusted,
            recipeTimeoutMs: limits.recipeTimeoutSeconds * 1000 + 2_000,
            jobTimeoutMs: limits.jobTimeoutSeconds * 1000,
            memoryLimitBytes: limits.memoryLimitMb * MB,
          });
          this.describeSandbox(step, recipes.length, done);
          return done;
        });
        return this.withoutSecrets(ran);
      };
      /** The sandbox as a whole did not work. Ours, not the recipe's: try again, a few times. */
      const again = async (failure: string): Promise<FixEnd> => {
        if (attempt.attempts < limits.maxAttempts) {
          await releaseFix(db, attempt.id, this.id, { delayMs: this.backoff(attempt.attempts), error: failure });
          log.warn("the sandbox failed; the fix will be tried again", { attempt: attempt.attempts, error: failure });
          return { outcome: "put_back" };
        }
        return end("failed", failure, known);
      };

      const first = await sandbox(content, true);
      if (this.killed || this.outOfTime || leaseLost) throw new LeaseLostError();
      if (first.failure !== undefined) return again(first.failure);
      const outcome = first.outcomes.map((item) => redactOutcome(item, this.mask)).find((item) => item.recipeId === recipeId);
      if (first.fixFailure !== undefined) return end("rejected", first.fixFailure, known, "stopped");
      const produced = first.fix;
      if (!produced || produced.recipeId !== recipeId || produced.status === "skipped") {
        const unset = this.missingSecrets(plan.byId.get(recipeId)?.manifest.secrets);
        const why =
          unset.length > 0
            ? `not set for the workers: ${unset.map(secretVariable).join(", ")}`
            : (first.skipped.find((item) => item.recipeId === recipeId)?.reason ?? produced?.reason);
        return end("failed", `The check of "${recipeId}" could not be evaluated${why ? `: ${why}` : "."}`, known);
      }
      if (produced.status === "not_failing") {
        if (outcome?.status === "error")
          return end("failed", `The check did not run: ${outcome.error?.message ?? "it ended in an error"}`, known);
        return end(
          "not_needed",
          `The check reports ${outcome?.status ?? "no failure"} at ${headSha.slice(0, 7)}: there is nothing to fix.`,
          known,
        );
      }
      if (produced.status === "no_fix") return end("failed", `The recipe "${recipeId}" has no fix.`, known);
      if (produced.status === "threw") return end("rejected", produced.reason ?? "The fix threw.", known, "threw");

      // From here on everything is checked on this side: the sandbox's word counts for nothing.
      const guarded = { paths: this.deps.kit.traits(refOf(connection)).guardedPaths, allowed: effectiveMode(connection, true).workflows };
      let sandboxFailure: string | undefined;
      const verified = await verifyFix({
        recipeId,
        dependencies: recipes.map((recipe) => recipe.id),
        content,
        title: produced.title,
        body: produced.body,
        operations: produced.operations,
        limits: changeSetLimits(config.remediation, guarded),
        evaluate: async (over) => {
          const second = await sandbox(over, false);
          sandboxFailure = second.failure;
          return second.outcomes.map((item) => redactOutcome(item, this.mask));
        },
        // A change that holds the value of a secret would be written to a repository: it is refused.
        ...(this.mask ? { mask: this.mask } : {}),
      });
      if (this.killed || this.outOfTime || leaseLost) throw new LeaseLostError();
      if (sandboxFailure !== undefined) return again(sandboxFailure);
      if (!verified.ok) return end("rejected", verified.reason, known);
      if (verified.changes.size === 0) return end("rejected", "The fix changes nothing.", known, "no_change");
      for (const path of verified.changes.keys()) {
        const why = unwritten.get(path);
        // What stands there is a link or something stranger. A fix made without seeing it does not replace it.
        if (why !== undefined)
          return end("rejected", `The fix touches ${path}, which is not an ordinary file in the repository (${why}).`, known, "not_a_file");
      }

      const described = await describeChanges(verified.changes, async (path) => ((await content.has(path)) ? content.read(path) : null));
      const files: StoredChange[] = described.map((change) => ({
        path: change.path,
        content: change.after,
        action: change.action,
        mode: executables.has(change.path) ? "100755" : "100644",
      }));
      const dryRun = attempt.preview_only || config.remediation.dryRun;
      const recipe = plan.byId.get(recipeId);
      const done = await finishFix(
        db,
        attempt.id,
        this.id,
        {
          state: dryRun ? "dry_run" : "verified",
          cause: dryRun ? "verified; not delivered" : "verified",
          ...(dryRun
            ? {
                reason: attempt.preview_only
                  ? "Only the change was asked for: nothing is delivered."
                  : "remediation.dryRun is on: nothing is delivered.",
              }
            : {}),
          fix: {
            catalogVersionId,
            recipeDigest: recipe?.digest ?? "",
            fixBasis: fixBasis(plan, resolved, recipeId),
            recipeVersion: recipe?.manifest.version ?? "",
            baseSha: headSha,
            hash: changeSetHash(verified.changes),
            files,
            diff: changeSetDiff(described),
            title: redactText(verified.title, this.mask),
            body: redactText(verified.body, this.mask),
            ...(outcome?.message === undefined ? {} : { message: outcome.message }),
            evidence: outcome?.evidence ?? [],
          },
        },
        now(),
      );
      if (!done) throw new LeaseLostError();
      this.fixes++;
      log.info("fix verified", { repository: repository.full_name, files: files.length, delivered: !dryRun });
      return { outcome: dryRun ? "dry_run" : "verified" };
    } finally {
      clearInterval(keeper);
      for (const child of mine) {
        child.kill();
        this.children.delete(child);
      }
      if (workspace !== undefined) await rm(workspace, { recursive: true, force: true }).catch(() => {});
    }
  }
}
