import { hostname } from "node:os";

import {
  BranchMovedError,
  gitBlobSha,
  ProviderError,
  type PullRequest,
  RateLimitedError,
  type RepositoryWriter,
} from "@lanterna-rubra/core";
import { type Configuration, storedConfiguration } from "@lanterna-rubra/declarative";
import {
  acquireLease,
  changeFix,
  claimDelivery,
  declineFinding,
  effectiveMode,
  finishRemediationTask,
  type FixAttemptRow,
  isSwitched,
  loadCatalogVersion,
  newestCatalogVersionId,
  nextRemediationTask,
  noteFix,
  PAUSE_SWITCH,
  postponeDelivery,
  releaseLease,
  type RemediationTaskRow,
  REMEDIATOR_LEASE,
  saveWriteAccess,
} from "@lanterna-rubra/store";
import type { Selectable } from "kysely";

import { type PlanCatalog, planCatalog, repoInfoFromRow } from "../catalog/plan.ts";
import type { ConnectionRef, CoreDeps, ProviderKit } from "../deps.ts";
import { OFF, type Span, type SpanContext, stageContext, type Telemetry } from "../telemetry/index.ts";
import { branchFor, commitHash, commitMessage, fixBasis, isGuarded, pullRequestText, readFooter, whyNotFixable } from "./fixes.ts";

export interface RemediatorDeps extends CoreDeps {
  /** The provider, with credentials that may write. Nothing else in the installation holds them. */
  kit: ProviderKit;
}

export interface RemediatorOptions {
  id?: string;
  /** How often it looks for something to do. */
  tickMs?: number;
  /** How long its lead lasts without being renewed. */
  leaseMs?: number;
  /** How long a delivery stays taken when the process that took it disappears. */
  holdMs?: number;
  /** How often what the provider grants is asked again. */
  accessEveryMs?: number;
  /** How often a delivery is tried before it is given up. */
  maxDeliveryAttempts?: number;
  /**
   * Requests that create content, per connection: the most in a minute and in an hour, where the
   * control repo does not say (`remediation.requestsPerMinute`, `requestsPerHour`). For tests:
   * a process uses the default.
   */
  pace?: { perMinute: number; perHour: number };
  now?: () => Date;
  /** Called after each request of a delivery that changed something. For tests that stop the process there. */
  onStep?(step: string, attemptId: number): void | Promise<void>;
}

/** What one reconciliation found and did. */
/** What `remediation` of a configuration says of the pace of writing. Either may be absent. */
export interface WritePaceFields {
  requestsPerMinute?: number | undefined;
  requestsPerHour?: number | undefined;
}

/** GitHub refuses more than 80 requests that create content in a minute and 500 in an hour; these stay under both. */
export const DEFAULT_WRITE_PACE = { perMinute: 60, perHour: 400 } as const;

/** The pace of writing: what the control repo says, then the default. */
export function writePace(
  configured: WritePaceFields,
  fallback: { perMinute: number; perHour: number } = DEFAULT_WRITE_PACE,
): { perMinute: number; perHour: number } {
  return { perMinute: configured.requestsPerMinute ?? fallback.perMinute, perHour: configured.requestsPerHour ?? fallback.perHour };
}

export interface ReconcileResult extends Record<string, unknown> {
  checked: number;
  merged: number;
  declined: number;
  obsolete: number;
  abandoned: number;
  takenOver: number;
  updating: number;
  /** Left as they are because writing is paused. */
  held: number;
}

interface Loaded {
  plan: PlanCatalog;
  config: Configuration;
}

type ConnectionRow = Selectable<import("@lanterna-rubra/store").Database["connection"]>;
type RepositoryRow = Selectable<import("@lanterna-rubra/store").Database["repository"]>;

class Killed extends Error {}
class Paused extends Error {}

const refOf = (connection: ConnectionRow): ConnectionRef => ({
  id: connection.id,
  provider: connection.provider,
  organization: connection.organization,
  project: connection.project,
  apiUrl: connection.api_url,
});

/**
 * The `remediator` role: the one process of an installation that writes to the provider. It
 * delivers verified fixes as pull requests, reads what became of the ones that are open, and
 * closes those nobody needs any more. One leads at a time, as with schedulers; it meets the
 * other roles in the database and nowhere else.
 */
export class Remediator {
  readonly id: string;
  private readonly tickMs: number;
  private readonly leaseMs: number;
  private readonly holdMs: number;
  private readonly now: () => Date;
  private readonly catalogs = new Map<number, Promise<Loaded>>();
  private readonly written = new Map<string, number[]>();
  private stopping = false;
  private killed = false;
  private lost = false;
  private loop: Promise<void> | undefined;
  private accessCheckedAt = 0;
  private readonly telemetry: Telemetry;
  /** Pull requests this remediator opened or moved, for tests and logs. */
  delivered = 0;

  constructor(
    private readonly deps: RemediatorDeps,
    private readonly options: RemediatorOptions = {},
  ) {
    this.id = options.id ?? `${hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.tickMs = options.tickMs ?? 2_000;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.holdMs = options.holdMs ?? 120_000;
    this.now = options.now ?? (() => new Date());
    this.telemetry = deps.telemetry ?? OFF;
  }

  private lead(leading: boolean): boolean {
    this.telemetry.metrics.remediatorLeader.set({}, leading ? 1 : 0);
    return leading;
  }

  /** The `remediate` stage of a run, as the span to put this remediator's work for that run under. */
  private async under(runId: number | null): Promise<SpanContext | undefined> {
    if (!this.telemetry.tracer.enabled || runId === null) return undefined;
    const run = await this.deps.db.selectFrom("run").select("trace").where("id", "=", runId).executeTakeFirst();
    return run ? stageContext(run, "remediate") : undefined;
  }

  /** A span around a piece of work for a run. Without a run that is traced, the work is done all the same. */
  private async traced<T>(
    name: string,
    runId: number | null,
    attributes: Record<string, string | number | null>,
    body: (span: Span) => Promise<T>,
  ): Promise<T> {
    const parent = await this.under(runId).catch(() => undefined);
    if (!parent) return body(this.telemetry.tracer.none);
    return this.telemetry.tracer.span(name, { parent, attributes }, body);
  }

  start(): void {
    this.loop = (async () => {
      while (!this.stopping) {
        try {
          await this.tick();
        } catch (error) {
          if (!(error instanceof Killed))
            this.deps.log.error("remediator tick failed", { remediator: this.id, error: (error as Error).message });
        }
        for (let waited = 0; waited < this.tickMs && !this.stopping; waited += 100) await Bun.sleep(Math.min(100, this.tickMs));
      }
    })();
    this.deps.log.info("remediator started", { remediator: this.id });
  }

  /** Stop after the request in progress. A delivery under way is continued by whoever leads next. */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.loop;
    await releaseLease(this.deps.db, REMEDIATOR_LEASE, this.id).catch(() => {});
    this.lead(false);
  }

  /** Disappear without a word, as a killed process does. For tests. */
  async kill(): Promise<void> {
    this.killed = true;
    this.stopping = true;
    await this.loop;
  }

  /** One round: lead if possible, learn what may be written, answer what was asked, deliver what waits. */
  async tick(): Promise<"standby" | "idle" | "worked"> {
    const { db } = this.deps;
    if (this.killed) return "standby";
    if (!this.lead(await acquireLease(db, REMEDIATOR_LEASE, this.id, this.leaseMs))) return "standby";
    this.lost = false;
    const keeper = setInterval(
      () => {
        if (this.killed) return;
        acquireLease(db, REMEDIATOR_LEASE, this.id, this.leaseMs)
          .then((leading) => {
            if (!this.lead(leading)) this.lost = true;
          })
          .catch(() => {});
      },
      Math.max(100, this.leaseMs / 3),
    );
    let worked = false;
    try {
      await this.refreshAccess();
      for (let task = await nextRemediationTask(db); task && this.leading(); task = await nextRemediationTask(db)) {
        await this.runTask(task);
        worked = true;
      }
      if (await this.paused()) return worked ? "worked" : "idle";
      await this.sweep();
      while (this.leading()) {
        const attempt = await claimDelivery(db, this.holdMs);
        if (!attempt) break;
        await this.traced(
          "fix deliver",
          attempt.run_id,
          { "lr.run.id": attempt.run_id, "lr.fix.id": attempt.id, "lr.recipe": attempt.recipe_id, "lr.connection": attempt.connection_id },
          (span) => this.deliver(attempt, span),
        );
        worked = true;
      }
      return worked ? "worked" : "idle";
    } catch (error) {
      if (error instanceof Killed) return "worked";
      throw error;
    } finally {
      clearInterval(keeper);
    }
  }

  private leading(): boolean {
    return !this.stopping && !this.killed && !this.lost;
  }

  // -------------------------------------------------------------------------------------------
  // What is known
  // -------------------------------------------------------------------------------------------

  private catalog(id: number): Promise<Loaded> {
    let loaded = this.catalogs.get(id);
    if (!loaded) {
      loaded = (async () => {
        const version = await loadCatalogVersion(this.deps.db, id);
        if (!version) throw new Error(`Catalog version ${id} does not exist`);
        return { plan: planCatalog(version), config: storedConfiguration(version.config) };
      })();
      this.catalogs.set(id, loaded);
      loaded.catch(() => this.catalogs.delete(id));
      for (const key of [...this.catalogs.keys()].slice(0, -4)) this.catalogs.delete(key);
    }
    return loaded;
  }

  /** The newest catalog version: what the control repo says now. */
  private async newest(): Promise<(Loaded & { id: number }) | undefined> {
    const id = await newestCatalogVersionId(this.deps.db);
    return id === undefined ? undefined : { id, ...(await this.catalog(id)) };
  }

  /** Whether writing is stopped: by the control repo, or by an operator. */
  private async paused(): Promise<boolean> {
    if (await isSwitched(this.deps.db, PAUSE_SWITCH)) return true;
    return (await this.newest())?.config.remediation.paused ?? false;
  }

  /**
   * Ask the provider what the installation may do, for every connection the control repo
   * declares read-write. The answer is what `/status`, the UI and every fix operation go by.
   */
  private readonly accessAsked = new Set<string>();

  private async refreshAccess(force = false): Promise<void> {
    const { db, log } = this.deps;
    // Everything now and then; a connection nothing is known about yet — new, or newly declared
    // read-write — at once, so that nobody waits a minute after the first sync to propose a fix.
    const due = force || Date.now() - this.accessCheckedAt >= (this.options.accessEveryMs ?? 60_000);
    if (due) this.accessCheckedAt = Date.now();
    let query = db.selectFrom("connection").selectAll().where("removed_at", "is", null).where("mode", "=", "read-write");
    if (!due) query = query.where("write_access", "is", null);
    // Once each: a provider that cannot be asked is asked again with all the others, not every tick.
    const connections = (await query.execute()).filter((connection) => due || !this.accessAsked.has(connection.id));
    for (const connection of connections) this.accessAsked.add(connection.id);
    for (const connection of connections) {
      try {
        const access = await this.deps.kit.provider(refOf(connection)).writeAccess();
        const before = connection.write_access;
        await saveWriteAccess(db, connection.id, access);
        if (!before || before.granted !== access.granted || before.missing.join() !== access.missing.join()) {
          if (access.granted) log.info("the connection can be written to", { connection: connection.id, workflows: access.workflows });
          else
            log.warn("the connection is declared read-write and cannot be written to", {
              connection: connection.id,
              missing: access.missing,
              ...(access.reason === undefined ? {} : { reason: access.reason }),
            });
        }
      } catch (error) {
        // Not knowing is not a reason to stop writing where it worked a minute ago, nor to start.
        log.warn("what the provider grants could not be found out", { connection: connection.id, error: (error as Error).message });
      }
    }
  }

  private async rows(attempt: FixAttemptRow): Promise<{ repository: RepositoryRow | undefined; connection: ConnectionRow | undefined }> {
    const { db } = this.deps;
    const repository = await db.selectFrom("repository").selectAll().where("id", "=", attempt.repository_id).executeTakeFirst();
    const connection = await db.selectFrom("connection").selectAll().where("id", "=", attempt.connection_id).executeTakeFirst();
    return { repository, connection };
  }

  private async writer(connection: ConnectionRow, fullName: string, workflows = false): Promise<RepositoryWriter> {
    // Minted for this repository, used for this piece of work, and dropped with it.
    return this.deps.kit.provider(refOf(connection)).openWriter(fullName, { workflows });
  }

  /** Whether one more delivery fits under the provider's limit on requests that create content. */
  private roomToWrite(connectionId: string, configured: WritePaceFields): number {
    const pace = writePace(configured, this.options.pace);
    const now = Date.now();
    const times = (this.written.get(connectionId) ?? []).filter((at) => now - at < 3_600_000);
    this.written.set(connectionId, times);
    const lastMinute = times.filter((at) => now - at < 60_000);
    if (lastMinute.length + 5 > pace.perMinute) return 60_000 - (now - (lastMinute[0] as number));
    if (times.length + 5 > pace.perHour) return 3_600_000 - (now - (times[0] as number));
    return 0;
  }

  // -------------------------------------------------------------------------------------------
  // Delivery
  // -------------------------------------------------------------------------------------------

  /**
   * Deliver one verified fix: a branch, a commit, a pull request, its labels. Every step looks
   * at what is there before it does anything, so that a delivery interrupted anywhere is
   * finished by doing it again — and one already made costs no write request at all.
   */
  private async deliver(attempt: FixAttemptRow, span: Span): Promise<void> {
    const { db } = this.deps;
    const { metrics } = this.telemetry;
    const log = this.deps.log.child({ remediator: this.id, fix: attempt.id, recipe: attempt.recipe_id });
    const said = (outcome: string) => {
      metrics.deliveries.inc({ outcome });
      span.set({ "lr.delivery.outcome": outcome });
    };
    const end = async (state: "failed" | "not_needed" | "dry_run" | "abandoned", reason: string) => {
      await changeFix(db, attempt.id, { from: "delivering", to: state, cause: `delivery ended: ${state}`, reason, at: this.now() });
      said(state);
      if (state === "failed") span.fail("the fix was not delivered");
      log.info("fix not delivered", { state, reason });
    };
    const postpone = (delayMs: number, why: string) => {
      said("postponed");
      return postponeDelivery(db, attempt.id, delayMs, why);
    };
    const { repository, connection } = await this.rows(attempt);
    if (!repository || !connection || repository.deleted_at !== null)
      return end("abandoned", "The repository is no longer in the inventory.");
    if (repository.archived) return end("abandoned", "The repository is archived: it cannot be written to.");
    const files = attempt.change_set?.files;
    if (attempt.catalog_version_id === null || !files || attempt.base_sha === null || attempt.change_set_hash === null)
      return end("failed", "The change set of this fix is not stored any more.");
    const { plan, config } = await this.catalog(attempt.catalog_version_id);
    const newest = await this.newest();
    if (newest?.config.remediation.dryRun) return end("dry_run", "remediation.dryRun is on: nothing is delivered.");

    const mode = effectiveMode(connection, true);
    if (mode.mode !== "read-write") return end("failed", mode.reason ?? "The connection is read-only.");
    const traits = this.deps.kit.traits(refOf(connection));
    const workflows = files.some((file) => isGuarded(file.path, traits.guardedPaths));
    if (workflows && !mode.workflows) return end("failed", "The fix changes a workflow file, and the connection does not allow that.");
    // A provider that takes no file mode would deliver the file without it, and the check that
    // passed on the fix would not pass on what was merged.
    const executable = files.find((file) => file.mode === "100755" && file.action === "create");
    if (executable && !traits.fileModes)
      return end("failed", `The fix adds an executable file (${executable.path}), and the provider's API cannot make a file executable.`);

    // What was true when the fix was asked for may not be any more.
    const state = await db
      .selectFrom("result_state")
      .select("effective_status")
      .where("repository_id", "=", repository.id)
      .where("recipe_id", "=", attempt.recipe_id)
      .executeTakeFirst();
    if (state?.effective_status !== "fail")
      return end("not_needed", `The recipe does not fail here any more (${state?.effective_status ?? "it is not evaluated"}).`);
    if (attempt.pr_number === null) {
      const open = await db
        .selectFrom("fix_attempt")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("repository_id", "=", repository.id)
        .where("state", "=", "open")
        .executeTakeFirstOrThrow();
      const limit = (newest?.config ?? config).remediation.maxOpenPerRepository;
      if (Number(open.count) >= limit)
        return end(
          "failed",
          `The repository has ${open.count} open pull requests of ours already; the limit is ${limit} (remediation.maxOpenPerRepository).`,
        );
    }
    const wait = this.roomToWrite(connection.id, (newest?.config ?? config).remediation);
    if (wait > 0) return postpone(wait, "Waiting for the provider's limit on requests that create content.");

    const recipe = plan.byId.get(attempt.recipe_id);
    const text = pullRequestText({
      attempt,
      files,
      recipe: recipe?.manifest ?? { title: attempt.recipe_id },
      remediation: config.remediation,
      maxBody: traits.pullRequestBodyLimit,
    });
    const message = commitMessage(text.title, attempt.recipe_id, attempt.change_set_hash);
    const before = async () => {
      if (this.killed) throw new Killed();
      if (this.lost) throw new Paused("another remediator leads now");
      if (await this.paused()) throw new Paused("remediation is paused");
    };
    // `requests`: how many requests that create content the step made. A commit is three: a tree, a commit, a ref.
    const after = async (step: string, requests = 1) => {
      const times = this.written.get(connection.id) ?? [];
      for (let made = 0; made < requests; made++) times.push(Date.now());
      this.written.set(connection.id, times);
      await this.options.onStep?.(step, attempt.id);
      if (this.killed) throw new Killed();
    };

    let created: { branch: string; sha: string } | undefined;
    let writer: RepositoryWriter | undefined;
    try {
      await before();
      writer = await this.writer(connection, repository.full_name, workflows);

      // --- The branch and its commit ---------------------------------------------------------
      let branch = attempt.branch ?? branchFor(attempt.recipe_id);
      let sha: string | undefined;
      for (const candidate of attempt.branch === null ? [branch, `${branch}-${attempt.id}`] : [branch]) {
        branch = candidate;
        const head = await writer.readBranch(candidate);
        if (head === null) {
          await before();
          sha = (await writer.commit({ branch: candidate, base: attempt.base_sha, message, changes: files })).sha;
          created = { branch: candidate, sha };
          await after("commit", 3);
          break;
        }
        if (commitHash(head.message) === attempt.change_set_hash && head.parents.length === 1 && head.parents[0] === attempt.base_sha) {
          // This very change set, on this very commit: delivered before, by us.
          sha = head.sha;
          break;
        }
        // Something else is there. It is moved only if it is the commit the engine put there last.
        const ours = await db
          .selectFrom("fix_attempt")
          .select("id")
          .where("repository_id", "=", repository.id)
          .where("recipe_id", "=", attempt.recipe_id)
          .where("pushed_sha", "=", head.sha)
          .where("taken_over", "=", false)
          .executeTakeFirst();
        if (ours) {
          await before();
          sha = (await writer.commit({ branch: candidate, base: attempt.base_sha, message, changes: files, replace: head.sha })).sha;
          await after("commit", 3);
          break;
        }
      }
      if (sha === undefined)
        return end(
          "failed",
          `A branch named ${branch} exists in the repository and is not the engine's: it was left alone, and nothing was delivered.`,
        );
      await db
        .updateTable("fix_attempt")
        .set({ branch, pushed_sha: sha, delivered_hash: attempt.change_set_hash, pushed_at: this.now() })
        .where("id", "=", attempt.id)
        .execute();

      // --- The pull request ------------------------------------------------------------------
      let pull = await writer.findPullRequest(branch);
      if (pull?.status !== "open") {
        await before();
        try {
          pull = await writer.openPullRequest({ branch, base: repository.default_branch ?? "main", title: text.title, body: text.body });
          await after("pull_request");
          if (text.rest !== undefined) {
            await before();
            await writer.comment(pull.number, text.rest);
            await after("comment");
          }
        } catch (error) {
          // Opened by the process that held this delivery before us, between our look and our request.
          const again = error instanceof ProviderError && error.status === 422 ? await writer.findPullRequest(branch) : null;
          if (again?.status !== "open") throw error;
          pull = again;
        }
      } else if (readFooter(pull.body ?? "")?.changeSet !== attempt.change_set_hash) {
        await before();
        await writer.updatePullRequest(pull.number, { title: text.title, body: text.body });
        await after("update");
        await before();
        await writer.comment(
          pull.number,
          `The fix was generated again on ${attempt.base_sha.slice(0, 7)} and this pull request was updated${attempt.reason ? `: ${attempt.reason}` : "."}`,
        );
        await after("comment");
      }

      // --- Labels: the ones that exist. Not having them is not an error. -----------------------
      if (config.remediation.labels && attempt.opened_at === null) {
        const has = new Set((pull.labels ?? []).map((label) => label.toLowerCase()));
        const wanted = ["lanterna-rubra", ...(recipe?.manifest.category ? [recipe.manifest.category] : [])].filter(
          (label) => !has.has(label.toLowerCase()),
        );
        if (wanted.length > 0) {
          await before();
          await writer.label(pull.number, wanted).then(
            (applied) => (applied.length > 0 ? after("label") : undefined),
            (error) => log.debug("labels were not applied", { error: (error as Error).message }),
          );
        }
      }

      const at = this.now();
      await changeFix(db, attempt.id, {
        from: "delivering",
        to: "open",
        cause: attempt.pr_number === null ? `pull request #${pull.number} opened` : `pull request #${pull.number} updated`,
        set: {
          pr_number: pull.number,
          pr_url: pull.url,
          pr_id: pull.id,
          opened_at: attempt.opened_at ?? at,
          checked_at: at,
          deliver_after: null,
        },
        at,
      });
      this.delivered++;
      said("open");
      metrics.pullRequests.inc({ outcome: attempt.pr_number === null ? "opened" : "updated" });
      log.info("fix delivered", { repository: repository.full_name, pullRequest: pull.number, branch });
    } catch (error) {
      if (error instanceof Killed) throw error;
      if (error instanceof Paused) return postpone(5_000, `Waiting: ${error.message}.`);
      const message = (error as Error).message;
      if (error instanceof RateLimitedError) return postpone(Math.max(1_000, error.resetAt.getTime() - Date.now()), message);
      const more = attempt.delivery_attempts < (this.options.maxDeliveryAttempts ?? 8);
      // The branch is not as it was a moment ago: look again, soon — and not for ever.
      if (error instanceof BranchMovedError && more) return postpone(2_000, message);
      const transient = !(error instanceof ProviderError) || error.transient;
      if (transient && more) {
        log.warn("delivery failed; it will be tried again", { attempt: attempt.delivery_attempts, error: message });
        return postpone(Math.min(300_000, 2_000 * 2 ** (attempt.delivery_attempts - 1)), message);
      }
      // For good. A branch this delivery made, with no pull request to show for it, is taken away again.
      if (created && writer && attempt.pr_number === null) {
        const head = await writer.readBranch(created.branch).catch(() => null);
        if (head?.sha === created.sha) await writer.deleteBranch(created.branch).catch(() => {});
      }
      await end("failed", `The provider refused: ${message}`);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Reconciliation
  // -------------------------------------------------------------------------------------------

  private async runTask(task: RemediationTaskRow): Promise<void> {
    const { db, log } = this.deps;
    try {
      await this.refreshAccess(true);
      const result = await this.traced(
        "pull requests reconcile",
        task.run_id,
        { "lr.run.id": task.run_id, "lr.task.id": task.id },
        async (span) => {
          const found = await this.reconcile(task);
          span.set({ "lr.pull_requests.checked": found.checked });
          return found;
        },
      );
      const { pullRequests } = this.telemetry.metrics;
      pullRequests.inc({ outcome: "merged" }, result.merged);
      pullRequests.inc({ outcome: "declined" }, result.declined);
      pullRequests.inc({ outcome: "obsolete" }, result.obsolete);
      pullRequests.inc({ outcome: "abandoned" }, result.abandoned);
      pullRequests.inc({ outcome: "taken_over" }, result.takenOver);
      await finishRemediationTask(db, task.id, { result });
      log.info("pull requests reconciled", { task: task.id, ...result });
    } catch (error) {
      if (error instanceof Killed) throw error;
      log.error("reconciliation failed", { task: task.id, error: (error as Error).message });
      await finishRemediationTask(db, task.id, { error: (error as Error).message });
    }
  }

  /**
   * Read what became of every open pull request of ours, and act on it: merged, declined, a
   * person's now, no longer needed, to be generated again, or gone.
   */
  private async reconcile(task: RemediationTaskRow): Promise<ReconcileResult> {
    const { db } = this.deps;
    const result: ReconcileResult = { checked: 0, merged: 0, declined: 0, obsolete: 0, abandoned: 0, takenOver: 0, updating: 0, held: 0 };
    let query = db.selectFrom("fix_attempt").selectAll().where("state", "=", "open").orderBy("id");
    if (task.scope.repositoryId !== undefined) query = query.where("repository_id", "=", task.scope.repositoryId);
    if (task.scope.recipeId !== undefined) query = query.where("recipe_id", "=", task.scope.recipeId);
    const attempts = await query.execute();
    if (attempts.length === 0) return result;

    const run =
      task.run_id === null
        ? undefined
        : await db.selectFrom("run").select("catalog_version_id").where("id", "=", task.run_id).executeTakeFirst();
    const current = run?.catalog_version_id ? await this.catalog(run.catalog_version_id) : await this.newest();
    const paused = await this.paused();
    const connections = new Map((await db.selectFrom("connection").selectAll().execute()).map((row) => [row.id, row]));

    // One request per hundred pull requests, whatever became of them.
    const states = new Map<string, PullRequest>();
    const unread = new Set<string>();
    for (const [connectionId, connection] of connections) {
      const ids = attempts
        .filter((attempt) => attempt.connection_id === connectionId && attempt.pr_id !== null)
        .map((attempt) => attempt.pr_id as string);
      if (ids.length === 0) continue;
      try {
        for (const [id, pull] of await this.deps.kit.provider(refOf(connection)).pullRequests(ids)) states.set(id, pull);
      } catch (error) {
        // Not having been told is not the same as being told it is gone.
        for (const id of ids) unread.add(id);
        this.deps.log.warn("pull requests could not be read", { connection: connectionId, error: (error as Error).message });
      }
    }

    for (const attempt of attempts) {
      if (!this.leading()) break;
      if (attempt.pr_id === null || unread.has(attempt.pr_id)) continue;
      result.checked++;
      const at = this.now();
      const connection = connections.get(attempt.connection_id);
      const repository = await db.selectFrom("repository").selectAll().where("id", "=", attempt.repository_id).executeTakeFirst();
      const pull = states.get(attempt.pr_id);
      const change = (
        to: "merged" | "declined" | "obsolete" | "abandoned",
        cause: string,
        reason: string | null,
        set: Record<string, unknown> = {},
      ) => changeFix(db, attempt.id, { from: "open", to, cause, reason, set: { checked_at: at, ...set }, at });

      if (!pull) {
        await change("abandoned", "the pull request is gone", "The pull request can no longer be found at the provider.");
        result.abandoned++;
        continue;
      }
      if (pull.status === "merged") {
        // The run that learns of it is the one after which "it still fails" means something.
        await change("merged", `pull request #${pull.number} was merged`, null, {
          merged_at: pull.mergedAt ? new Date(pull.mergedAt) : at,
          closed_at: pull.closedAt ? new Date(pull.closedAt) : at,
          ...(task.run_id === null ? {} : { run_id: task.run_id }),
        });
        result.merged++;
        continue;
      }
      const mine = !attempt.taken_over && pull.headSha === attempt.pushed_sha;
      const removeBranch = async () => {
        if (!mine || paused || !connection || !repository || pull.branchExists === false) return;
        const writer = await this.writer(connection, repository.full_name);
        const head = await writer.readBranch(pull.branch);
        if (head?.sha === attempt.pushed_sha) await writer.deleteBranch(pull.branch);
      };
      // Somebody said no. The finding is left alone for a while; only a person may ask again before then.
      const declined = async (closedAt: Date, cause: string) => {
        const days = current?.config.remediation.declineCooldownDays ?? 30;
        const until = new Date(closedAt.getTime() + days * 86_400_000);
        await change("declined", cause, `Declined; nothing is proposed by itself before ${until.toISOString().slice(0, 10)}.`, {
          closed_at: closedAt,
        });
        if (attempt.finding_id !== null) await declineFinding(db, attempt.finding_id, until);
        result.declined++;
      };
      if (pull.status === "closed") {
        const closedAt = pull.closedAt ? new Date(pull.closedAt) : at;
        if (pull.closedBySelf === true) {
          await change("obsolete", `pull request #${pull.number} was closed by the engine`, attempt.reason, { closed_at: closedAt });
          result.obsolete++;
        } else {
          // By closing it, or by deleting its branch where that closes it too.
          await declined(closedAt, `pull request #${pull.number} was closed without merging`);
        }
        await removeBranch().catch((error) =>
          this.deps.log.debug("the branch was not removed", { fix: attempt.id, error: (error as Error).message }),
        );
        continue;
      }

      // --- Still open ------------------------------------------------------------------------
      if (!repository || !connection || repository.deleted_at !== null || repository.archived) {
        await change("abandoned", "the repository is gone", "The repository was archived, deleted or left the scope.");
        result.abandoned++;
        continue;
      }
      // Open, and its branch is gone: a provider that does not close a pull request when its
      // branch is deleted — Azure DevOps — leaves it standing with nothing behind it. It is the
      // refusal it is elsewhere, and the engine closes what is its own.
      if (pull.branchExists === false) {
        if (paused) {
          result.held++;
          continue;
        }
        const writer = await this.writer(connection, repository.full_name);
        await writer.comment(
          pull.number,
          "The branch of this pull request was deleted, so it is closed. Nothing is proposed here again for a while.",
        );
        await writer.closePullRequest(pull.number);
        await declined(at, `the branch of pull request #${pull.number} was deleted`);
        continue;
      }
      let takenOver = attempt.taken_over;
      if (!takenOver && pull.headSha !== attempt.pushed_sha) {
        // The branch moved, and not by us. If what the pull request changes is still exactly our
        // change set — the base was merged into it, say — it is still ours. Anything else, and it
        // is a person's from now on: never moved, never deleted.
        const changed = await (await this.writer(connection, repository.full_name)).changedFiles(pull.number);
        const stored = attempt.change_set?.files ?? [];
        const same =
          attempt.change_set !== null &&
          changed.size === stored.length &&
          stored.every(
            (file) => changed.get(file.path) === (file.content === null ? null : gitBlobSha(file.content)) && changed.has(file.path),
          );
        if (same) {
          await db.updateTable("fix_attempt").set({ pushed_sha: pull.headSha, checked_at: at }).where("id", "=", attempt.id).execute();
          await noteFix(db, attempt, "the branch was brought up to date with its base; the change is still the engine's", {
            head: pull.headSha,
          });
          attempt.pushed_sha = pull.headSha;
        } else {
          await db.updateTable("fix_attempt").set({ taken_over: true, checked_at: at }).where("id", "=", attempt.id).execute();
          await noteFix(db, attempt, "a person's commits are on the branch: the engine leaves it alone from now on", {
            head: pull.headSha,
          });
          takenOver = true;
          result.takenOver++;
        }
      }

      // Is it still needed?
      const state = await db
        .selectFrom("result_state")
        .select(["effective_status", "enforcement"])
        .where("repository_id", "=", repository.id)
        .where("recipe_id", "=", attempt.recipe_id)
        .executeTakeFirst();
      const resolved = current?.plan.resolve(repoInfoFromRow(connection.provider, repository, repository.head_sha));
      const refusal = current && resolved ? whyNotFixable(current.plan, resolved, attempt.recipe_id) : undefined;
      const why =
        refusal?.code === "fix_disabled" ||
        refusal?.code === "no_fix" ||
        refusal?.code === "unknown_recipe" ||
        refusal?.code === "not_applied"
          ? refusal.reason
          : !state || state.enforcement === null
            ? "The recipe is no longer applied to this repository."
            : state.effective_status === "exempt"
              ? "An exemption covers this recipe here now."
              : state.effective_status === "pass" || state.effective_status === "not_applicable"
                ? "The check passes now: the finding was resolved another way."
                : undefined;
      if (why !== undefined) {
        if (paused) {
          result.held++;
          continue;
        }
        const writer = await this.writer(connection, repository.full_name);
        if (takenOver) {
          // A person's branch: said once, and left to them.
          if (attempt.reason === null) {
            await writer.comment(
              pull.number,
              `${why}\n\nThis pull request has commits that are not the engine's, so it is left open for you to decide.`,
            );
            await db.updateTable("fix_attempt").set({ reason: why, checked_at: at }).where("id", "=", attempt.id).execute();
            await noteFix(db, attempt, "no longer needed; left open, because the branch is a person's", { why });
          }
          continue;
        }
        await writer.comment(pull.number, `${why}\n\nClosing this pull request: it is no longer needed.`);
        await writer.closePullRequest(pull.number);
        const head = await writer.readBranch(pull.branch);
        if (head?.sha === attempt.pushed_sha) await writer.deleteBranch(pull.branch);
        await change("obsolete", `pull request #${pull.number} closed: no longer needed`, why, { closed_at: at });
        result.obsolete++;
        continue;
      }

      // Would the fix be another one now, or can this one no longer be merged?
      const digest = current?.plan.byId.get(attempt.recipe_id)?.digest;
      const basis = current && resolved ? fixBasis(current.plan, resolved, attempt.recipe_id) : undefined;
      const cause =
        digest !== undefined && attempt.recipe_digest !== null && digest !== attempt.recipe_digest
          ? "the recipe changed"
          : // A fix made before the basis was recorded is compared by its recipe alone.
            basis !== undefined && attempt.fix_basis !== null && basis !== attempt.fix_basis
            ? "the recipe's parameters changed"
            : pull.mergeable === false
              ? "it could no longer be merged"
              : undefined;
      if (cause !== undefined && !takenOver && state?.effective_status === "fail") {
        // In dry-run mode nothing is delivered, so nothing is generated to be delivered either.
        if (paused || current?.config.remediation.dryRun) {
          result.held++;
          continue;
        }
        await changeFix(db, attempt.id, {
          from: "open",
          to: "requested",
          cause: `to be generated again: ${cause}`,
          reason: cause,
          set: {
            available_at: at,
            attempts: 0,
            delivery_attempts: 0,
            checked_at: at,
            ...(task.run_id === null ? {} : { run_id: task.run_id }),
          },
          at,
        });
        result.updating++;
        continue;
      }
      await db.updateTable("fix_attempt").set({ checked_at: at }).where("id", "=", attempt.id).execute();
    }
    return result;
  }

  /**
   * A pull request whose fix ended somewhere else — generated again and found unnecessary, or
   * rejected this time — is closed, with the reason, and its branch removed if it is ours.
   */
  private async sweep(): Promise<void> {
    const { db, log } = this.deps;
    const left = await db
      .selectFrom("fix_attempt")
      .selectAll()
      .where("state", "in", ["not_needed", "rejected", "failed", "dry_run"])
      .where("pr_number", "is not", null)
      .where("closed_at", "is", null)
      .where("merged_at", "is", null)
      .orderBy("id")
      .limit(50)
      .execute();
    for (const attempt of left) {
      if (!this.leading()) return;
      const { repository, connection } = await this.rows(attempt);
      const done = () => db.updateTable("fix_attempt").set({ closed_at: this.now() }).where("id", "=", attempt.id).execute();
      if (
        !repository ||
        !connection ||
        repository.deleted_at !== null ||
        repository.archived ||
        effectiveMode(connection, true).mode !== "read-write"
      ) {
        await done();
        continue;
      }
      try {
        const writer = await this.writer(connection, repository.full_name);
        const pull = attempt.branch === null ? null : await writer.findPullRequest(attempt.branch);
        if (pull?.status === "open" && pull.number === attempt.pr_number) {
          const said =
            attempt.state === "not_needed"
              ? "The check passes now: this pull request is no longer needed."
              : `The fix could not be generated again${attempt.reason ? `: ${attempt.reason}` : "."}`;
          await writer.comment(pull.number, `${said}\n\nClosing this pull request.`);
          await writer.closePullRequest(pull.number);
          if (!attempt.taken_over && pull.headSha === attempt.pushed_sha) await writer.deleteBranch(pull.branch);
          await noteFix(db, attempt, `pull request #${pull.number} closed: its fix ended as ${attempt.state}`);
        }
        await done();
      } catch (error) {
        if (error instanceof ProviderError && !error.transient) await done();
        log.warn("a pull request that is no longer needed could not be closed", { fix: attempt.id, error: (error as Error).message });
      }
    }
  }
}
