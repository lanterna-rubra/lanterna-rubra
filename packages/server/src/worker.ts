import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import {
  calendarDay,
  canCarryForward,
  type ContentSource,
  type ContextTransport,
  createHost,
  DirectoryContent,
  type ErrorKind,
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
  type Status,
  type TrustedRecipeInfo,
} from "@lanterna-rubra/core";
import { type Configuration, configurationDocument } from "@lanterna-rubra/declarative";
import {
  buryJob,
  claimJob,
  completeJob,
  extendLease,
  getRun,
  heartbeat,
  type JobRow,
  loadCatalogVersion,
  loadStates,
  pauseConnection,
  recordRecipeStats,
  releaseJob,
  removeWorker,
  type ResultWrite,
  suspendedRecipes,
  writeResults,
} from "@lanterna-rubra/store";

import { BrokerRefusedError, PACED } from "./broker.ts";
import type { CoreDeps, ProviderKit, TokenBroker } from "./deps.ts";
import { type IsolationLevel, type SandboxLauncher, spawnSandbox, verifyIsolation } from "./isolation.ts";
import { ALL_INPUTS, closureOf, dependentsOf, fingerprints, govern, type PlanCatalog, planCatalog, repoInfoFromRow } from "./plan.ts";
import { ENGINE_VERSION } from "./version.ts";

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
  /** Start sandbox processes some other way. For tests. */
  spawn?: () => SandboxProcess | Promise<SandboxProcess>;
  /** The time results are stamped with. The system clock, unless a test moves time. */
  now?: () => Date;
}

interface LoadedCatalog {
  plan: PlanCatalog;
  config: Configuration;
  trusted: Map<string, TrustedRecipeInfo>;
}

/** Errors a recipe is responsible for. Only these count toward its circuit breaker. */
const RECIPE_ERRORS: ReadonlySet<ErrorKind> = new Set(["exception", "timeout", "invalid_result", "invalid_params"]);
const MB = 1024 * 1024;

class LeaseLostError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  private slots: Promise<void>[] = [];
  private stopping = false;
  private killed = false;
  private active = 0;
  private beat: ReturnType<typeof setInterval> | undefined;
  /** Jobs this worker finished, for tests and logs. */
  completed = 0;

  constructor(
    private readonly deps: WorkerDeps,
    private readonly options: WorkerOptions,
  ) {
    this.id = options.id ?? `${hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.concurrency = Math.max(1, options.concurrency ?? 4);
    this.leaseMs = options.leaseMs ?? 60_000;
    this.pollMs = options.pollMs ?? 1_000;
  }

  /** Check that sandbox processes can be started at the configured level, then begin claiming jobs. */
  async start(): Promise<void> {
    if (!this.options.spawn) this.launcher = await verifyIsolation(this.options.isolation);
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
  }

  private readonly startedAt = new Date();

  /** Stop claiming, finish the jobs in flight, and leave. */
  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.all(this.slots);
    clearInterval(this.beat);
    await removeWorker(this.deps.db, this.id).catch(() => {});
    this.deps.log.info("worker stopped", { worker: this.id, completed: this.completed });
  }

  /**
   * Disappear the way a killed process does: nothing in flight is finished, released or
   * written. For tests of what the rest of the system does about it.
   */
  async kill(): Promise<void> {
    this.killed = true;
    this.stopping = true;
    clearInterval(this.beat);
    for (const child of this.children) child.kill();
    await Promise.all(this.slots);
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      let job: JobRow | undefined;
      try {
        job = await claimJob(this.deps.db, this.id, this.leaseMs);
      } catch (error) {
        // The database being away for a moment is not a reason to stop.
        this.deps.log.warn("could not ask for a job", { worker: this.id, error: (error as Error).message });
      }
      if (!job) {
        await sleep(this.pollMs * (0.75 + Math.random() * 0.5));
        continue;
      }
      this.active++;
      try {
        await this.process(job);
      } catch (error) {
        if (this.killed || error instanceof LeaseLostError || error instanceof BrokerRefusedError) continue;
        // Whatever went wrong here is ours, not the recipe's: give the job back and let it be retried.
        this.deps.log.error("job failed unexpectedly", { worker: this.id, job: job.id, run: job.run_id, error: (error as Error).message });
        await releaseJob(this.deps.db, job.id, this.id, { delayMs: this.backoff(job.attempts), error: (error as Error).message }).catch(
          () => {},
        );
      } finally {
        this.active--;
      }
    }
  }

  private backoff(attempt: number): number {
    return Math.min(60_000, 1_000 * 2 ** Math.max(0, attempt - 1));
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
        return { plan, config: configurationDocument.parse(version.config), trusted };
      })();
      this.catalogs.set(id, loaded);
      loaded.catch(() => this.catalogs.delete(id));
      // A worker sees one catalog version per run; a couple are kept for the hand-over between runs.
      for (const key of [...this.catalogs.keys()].slice(0, -3)) this.catalogs.delete(key);
    }
    return loaded;
  }

  private async process(job: JobRow): Promise<void> {
    const { db } = this.deps;
    const log = this.deps.log.child({ worker: this.id, run: job.run_id, job: job.id });
    const run = await getRun(db, job.run_id);
    if (!run || run.catalog_version_id === null || run.clock === null) throw new Error(`Run ${job.run_id} has no catalog version yet`);
    const { plan, config, trusted } = await this.catalog(run.catalog_version_id);
    const limits = config.execution;
    const repository = await db.selectFrom("repository").selectAll().where("id", "=", job.repository_id).executeTakeFirst();
    const connection = await db.selectFrom("connection").selectAll().where("id", "=", job.connection_id).executeTakeFirst();
    if (!repository || !connection || repository.deleted_at !== null) {
      await completeJob(db, job.id, this.id, { skipped: "the repository is no longer in the inventory" });
      return;
    }
    const jobLog = log.child({ repository: repository.full_name });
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
    const stored = (await loadStates(db, [repository.id])).get(repository.id) ?? new Map<string, { fingerprint: string; status: string }>();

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
      write(recipeId, { status: "error", evidence: [], error: { kind, message: redactText(message) }, durationMs: 0 });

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
          const token = await this.deps.broker.tokenFor({ id: job.id, workerId: this.id });
          requests.token = 1;
          workspace = await mkdtemp(join(this.deps.workDir, `job-${job.id}-`));
          requests["content.archive"] = 1;
          const materialized = await this.deps.kit.fetchContent(
            { id: connection.id, provider: connection.provider, organization: connection.organization, apiUrl: connection.api_url },
            {
              fullName: repository.full_name,
              sha: headSha,
              directory: workspace,
              token: token.token,
              limits: { maxBytes: limits.maxArchiveMb * MB },
            },
          );
          if (materialized.skipped.length > 0) jobLog.debug("archive entries were not written", { skipped: materialized.skipped.length });
          content = new DirectoryContent(workspace, { enumerate: "walk" });
        } catch (error) {
          if (error instanceof BrokerRefusedError) throw error;
          if (error instanceof RateLimitedError) {
            // Nobody's fault: put the job aside until the limit resets, and hold back the others too.
            await pauseConnection(db, connection.id, error.resetAt);
            await releaseJob(db, job.id, this.id, {
              delayMs: Math.max(1_000, error.resetAt.getTime() - Date.now()),
              error: error.message,
              refund: true,
            });
            const detail = { connection: connection.id, until: error.resetAt.toISOString() };
            // The server holding itself back is the plan working; the provider saying no is news.
            if (error.resource === PACED) jobLog.debug("the connection's budget for this minute is spent; the job waits", detail);
            else jobLog.warn("rate limit reached; the connection is paused", detail);
            return;
          }
          const message = (error as Error).message;
          const transient = !(error instanceof ProviderError) || error.transient;
          if (transient && job.attempts < limits.maxAttempts) {
            await releaseJob(db, job.id, this.id, { delayMs: this.backoff(job.attempts), error: message });
            jobLog.warn("content could not be fetched; the job will be retried", { attempt: job.attempts, error: message });
            return;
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
          recipes: evaluate.map((recipe) =>
            recipe.stored.source === undefined
              ? { id: recipe.id, kind: recipe.stored.kind }
              : { id: recipe.id, kind: recipe.stored.kind, source: recipe.stored.source },
          ),
          select: evaluate.map((recipe) => recipe.id),
          params: resolved.params,
          known: {},
          now: run.clock.toISOString(),
          timeoutMs: limits.recipeTimeoutSeconds * 1000,
          inputs: ALL_INPUTS,
        };
        const result = await runInSandbox({
          job: sandboxJob,
          spawn: async () => {
            if (leaseLost || this.killed) throw new LeaseLostError("the job is no longer this worker's");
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
        if (this.killed || leaseLost) throw new LeaseLostError();

        if (result.failure !== undefined && job.attempts < limits.maxAttempts) {
          await releaseJob(db, job.id, this.id, { delayMs: this.backoff(job.attempts), error: result.failure });
          jobLog.warn("the sandbox failed; the job will be retried", { attempt: job.attempts, error: result.failure });
          return;
        }
        if (result.failure !== undefined) buried = result.failure;

        const reported = new Map(result.outcomes.map((outcome) => [outcome.recipeId, outcome]));
        const skipped = new Map(result.skipped.map((item) => [item.recipeId, item]));
        for (const recipe of evaluate) {
          const raw = reported.get(recipe.id);
          if (!raw) {
            const why =
              result.failure ??
              (skipped.has(recipe.id)
                ? `It was not evaluated: ${skipped.get(recipe.id)?.reason}`
                : `The job's time limit of ${limits.jobTimeoutSeconds} s was reached before it was evaluated`);
            writes.push(failed(recipe.id, "infrastructure", why));
            continue;
          }
          const outcome: RecipeOutcome = redactOutcome(raw);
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

      if (this.killed || leaseLost) throw new LeaseLostError();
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
      for (const recipeId of suspendedNow) {
        jobLog.warn("recipe suspended for the rest of the run: it errors too often", {
          recipe: recipeId,
          threshold: config.circuitBreaker.errorRatio,
        });
      }
      jobLog.debug("job finished", summary);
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
