import type { Configuration } from "@lanterna-rubra/declarative";
import {
  activeCampaigns,
  audit,
  changeCampaign,
  changeFix,
  createFixAttempt,
  type Db,
  effectiveMode,
  FixInProgressError,
  getRemediationTask,
  isSwitched,
  LIVE_FIX_STATES,
  PAUSE_SWITCH,
  releaseFixAttempts,
  remediatorRunning,
  requestReconcile,
  type RunRow,
  settleMerged,
} from "@lanterna-rubra/store";

import { checkBreakers, type Suspension, suspensions } from "./breaker.ts";
import { type Choice, choose, findCandidates, type NotCandidates, usedBy } from "./candidates.ts";
import type { Logger } from "./log.ts";
import type { PlanCatalog } from "./plan.ts";

/** What a run opened by itself — for `auto` and for campaigns — and what it left for later. */
export interface OpenedByItself {
  /** Pairs a pull request would be opened for, were there no limits, when the stage began. */
  candidates: number;
  /** Failing pairs with a fix that are not candidates, by why. */
  not: NotCandidates;
  /** Fixes this run asked for by itself, by who wanted them. */
  asked: { auto: number; campaign: number };
  /** Candidates left for a later run, by the limit that held each back. */
  held: Choice["held"];
  /** Recipes this run stopped asking for fixes: too many of them were refused. */
  stopped: string[];
  /** Why nothing was chosen, when nothing was. */
  skipped?: string;
}

export interface RemediateResult extends Record<string, unknown> {
  /** `read-write` when at least one connection can be written to now. */
  mode: "read-only" | "read-write";
  /** Per connection: the mode in effect, and why when it is read-only. */
  connections: Record<string, { mode: "read-only" | "read-write"; code?: string; reason?: string }>;
  paused: boolean;
  dryRun: boolean;
  /** What reading the open pull requests found. Null when nobody was there to read them. */
  reconciled: Record<string, unknown> | null;
  /** Merged pull requests whose effect this run settled. */
  settled: { fixed: number; withoutEffect: number };
  /** The fixes this run carried, by the state it left them in. */
  fixes: Record<string, number>;
  /** Absent in a run that opens nothing by itself: a rescan, one fix, one recipe. */
  byItself?: OpenedByItself;
  /** Recipes whose `auto` is suspended, with who suspended each and why. */
  suspended: Suspension[];
  /** What the breaker did in this run. */
  breaker?: { tripped: string[]; resumed: string[] };
  /** Campaigns this run found nothing left to do for. */
  campaignsCompleted: number[];
  /** Set when the stage ended with work still under way, and why. */
  left?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The remediation stage of a run, as the scheduler sees it: ask the remediator to read what
 * became of the open pull requests, settle what the merged ones did, let workers take the
 * fixes this run was asked for, and wait until each of them rests — open, or ended. The
 * scheduler writes nothing to the provider and holds nothing that could.
 */
export async function remediateRun(
  db: Db,
  run: RunRow,
  config: Configuration,
  options: { checkpoint(): void; pollMs: number; now(): Date; log: Logger; plan: PlanCatalog },
): Promise<RemediateResult> {
  const { checkpoint, pollMs, log } = options;
  const running = await remediatorRunning(db);
  const connections = await db.selectFrom("connection").selectAll().where("removed_at", "is", null).execute();
  const modes = new Map(connections.map((connection) => [connection.id, effectiveMode(connection, running)]));
  const paused = config.remediation.paused || (await isSwitched(db, PAUSE_SWITCH));
  const result: RemediateResult = {
    mode: [...modes.values()].some((mode) => mode.mode === "read-write") ? "read-write" : "read-only",
    connections: Object.fromEntries(
      [...modes].map(([id, mode]) => [
        id,
        {
          mode: mode.mode,
          ...(mode.code === undefined ? {} : { code: mode.code }),
          ...(mode.reason === undefined ? {} : { reason: mode.reason }),
        },
      ]),
    ),
    paused,
    dryRun: config.remediation.dryRun,
    reconciled: null,
    settled: { fixed: 0, withoutEffect: 0 },
    fixes: {},
    suspended: [],
    campaignsCompleted: [],
  };
  const scope =
    (run.kind === "rescan" || run.kind === "fix") && run.params.repositoryId !== undefined
      ? { repositoryId: run.params.repositoryId }
      : run.kind === "campaign" && run.params.recipeId !== undefined
        ? { recipeId: run.params.recipeId }
        : {};

  // What became of the pull requests that are open. Reading them is the remediator's too:
  // nothing else in the installation talks to the provider about a pull request.
  if (result.mode === "read-write") {
    const open = await db
      .selectFrom("fix_attempt")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .where("state", "=", "open")
      .$if(scope.repositoryId !== undefined, (query) => query.where("repository_id", "=", scope.repositoryId as number))
      .$if(scope.recipeId !== undefined, (query) => query.where("recipe_id", "=", scope.recipeId as string))
      .executeTakeFirstOrThrow();
    if (Number(open.count) > 0) {
      const task = await requestReconcile(db, { runId: run.id, scope });
      for (let away = 0; ;) {
        const current = await getRemediationTask(db, task.id);
        if (!current || current.status === "done" || current.status === "failed") {
          result.reconciled = current?.result ?? null;
          if (current?.error) log.warn("the open pull requests could not be reconciled", { error: current.error });
          break;
        }
        // A remediator that is gone answers nothing. The run does not wait for it for ever.
        away = (await remediatorRunning(db)) ? 0 : away + 1;
        if (away >= 5) {
          result.left = "The remediator went away before the open pull requests were read.";
          break;
        }
        checkpoint();
        await sleep(pollMs);
      }
    } else result.reconciled = { checked: 0 };
    result.settled = await settleMerged(db, run.id, scope);
  }

  // The fixes this run was asked for.
  const asked = await db
    .selectFrom("fix_attempt")
    .selectAll()
    .where("run_id", "=", run.id)
    .where("state", "=", "requested")
    .where("available_at", "is", null)
    .execute();
  const release: number[] = [];
  for (const attempt of asked) {
    const refuse = (to: "failed" | "not_needed", reason: string) =>
      changeFix(db, attempt.id, { from: "requested", to, cause: `not started: ${to}`, reason, at: options.now() });
    const state = await db
      .selectFrom("result_state")
      .select("effective_status")
      .where("repository_id", "=", attempt.repository_id)
      .where("recipe_id", "=", attempt.recipe_id)
      .executeTakeFirst();
    if (state?.effective_status !== "fail") {
      await refuse("not_needed", `The recipe does not fail here any more (${state?.effective_status ?? "it is not evaluated"}).`);
      continue;
    }
    if (!attempt.preview_only) {
      // Only seeing the change needs nothing but reading. Everything else needs a connection that can be written to.
      const mode = modes.get(attempt.connection_id);
      if (mode?.mode !== "read-write") {
        await refuse("failed", mode?.reason ?? "The connection is read-only.");
        continue;
      }
      if (paused) {
        await refuse("failed", "Remediation is paused.");
        continue;
      }
    }
    release.push(attempt.id);
  }
  await releaseFixAttempts(db, release);

  // A run does not wait for people: only until what it started is delivered, or has ended.
  const live: readonly string[] = LIVE_FIX_STATES.filter((state) => state !== "open");
  const rest = async (): Promise<string | undefined> => {
    for (;;) {
      const rows = await db
        .selectFrom("fix_attempt")
        .select(["state", (eb) => eb.fn.countAll<number>().as("count")])
        .where("run_id", "=", run.id)
        .groupBy("state")
        .execute();
      result.fixes = Object.fromEntries(rows.map((row) => [row.state, Number(row.count)]));
      const waiting = rows.filter((row) => live.includes(row.state));
      if (waiting.length === 0) return undefined;
      if (waiting.every((row) => row.state === "verified" || row.state === "delivering")) {
        // Verified, and nobody may deliver it now. It is delivered when somebody may.
        if (config.remediation.paused || (await isSwitched(db, PAUSE_SWITCH)))
          return "Remediation is paused: verified fixes wait to be delivered.";
        if (!(await remediatorRunning(db))) return "No remediator is running: verified fixes wait to be delivered.";
      }
      checkpoint();
      await sleep(pollMs);
    }
  };
  const left = await rest();
  if (left !== undefined) result.left = left;

  // What the engine opens by itself: for recipes in `auto`, and for campaigns. A night does it
  // for all of them; a campaign that has just begun, for itself.
  const nightly = run.kind === "incremental" || run.kind === "full";
  const only = run.kind === "campaign" ? run.params.campaignId : undefined;
  if (nightly) {
    const breaker = await checkBreakers(db, { plan: options.plan, remediation: config.remediation, now: options.now() });
    result.breaker = { tripped: breaker.tripped, resumed: breaker.resumed };
    for (const recipe of breaker.tripped)
      log.warn("auto mode was suspended for a recipe: too many of its pull requests were declined", { recipe });
  }
  result.suspended = await suspensions(db);
  if (nightly || only !== undefined) {
    const byItself: OpenedByItself = {
      candidates: 0,
      not: { manual: 0, disabled: 0, readOnly: 0, underWay: 0, cooldown: 0, suspended: 0, unchanged: 0, withoutEffect: 0 },
      asked: { auto: 0, campaign: 0 },
      held: { run: 0, recipe: 0, repository: 0, campaignRate: 0, stopped: 0 },
      stopped: [],
    };
    result.byItself = byItself;
    const suspended = new Set(result.suspended.map((item) => item.recipeId));
    const look = async () => {
      const campaigns = (await activeCampaigns(db)).filter((campaign) => only === undefined || campaign.id === only);
      const list = await findCandidates(db, { plan: options.plan, config, modes, campaigns, suspended, now: options.now() });
      // A run that a campaign began serves that campaign, and leaves `auto` to the night.
      const candidates =
        only === undefined
          ? list.candidates
          : list.candidates.filter((item) => item.campaigns.includes(only)).map((item) => ({ ...item, auto: false }));
      return { campaigns, list, candidates };
    };
    if (result.mode !== "read-write") byItself.skipped = "No connection can be written to.";
    else if (paused) byItself.skipped = "Remediation is paused.";
    else if (result.left !== undefined) byItself.skipped = result.left;
    else {
      // In rounds: a fix that is refused opens nothing, and leaves its place to the next candidate.
      for (let round = 0; round < 8; round++) {
        checkpoint();
        const { campaigns, list, candidates } = await look();
        const used = await usedBy(db, run.id);
        if (round === 0) {
          byItself.candidates = candidates.length;
          byItself.not = list.not;
        }
        const choice = choose(candidates, used, config.remediation, new Map(campaigns.map((campaign) => [campaign.id, campaign.rate])), {
          probe: true,
        });
        byItself.held = choice.held;
        byItself.stopped = [...used.stopped].sort();
        if (choice.chosen.length === 0) break;
        for (const item of choice.chosen) {
          const by = item.origin === "campaign" ? `campaign:${item.campaignId}` : `policy:${item.policy}`;
          try {
            await db.transaction().execute(async (tx) => {
              const attempt = await createFixAttempt(tx, {
                repositoryId: item.repositoryId,
                recipeId: item.recipeId,
                connectionId: item.connectionId,
                findingId: item.findingId,
                requestedBy: by,
                origin: item.origin,
                ...(item.campaignId === undefined ? {} : { campaignId: item.campaignId }),
                runId: run.id,
                available: true,
                cause:
                  item.origin === "campaign"
                    ? `asked for by campaign ${item.campaignId}`
                    : `asked for by the policy "${item.policy}" (auto)`,
              });
              await audit(tx, {
                actor: by,
                action: "fix.propose",
                resourceType: "repository",
                resourceId: String(item.repositoryId),
                detail: { fixId: attempt.id, runId: run.id, recipeId: item.recipeId },
              });
            });
            byItself.asked[item.origin]++;
          } catch (error) {
            // Somebody asked for the same fix in the meantime. Theirs counts.
            if (!(error instanceof FixInProgressError)) throw error;
          }
        }
        const unfinished = await rest();
        if (unfinished !== undefined) {
          result.left = unfinished;
          break;
        }
      }
      // A campaign with nobody left to open a pull request for, and nothing under way, is complete.
      if (result.left === undefined) {
        const { campaigns, list } = await look();
        for (const campaign of campaigns) {
          const remaining = list.campaigns.get(campaign.id);
          if (!remaining || remaining.candidates > 0 || remaining.waiting > 0) continue;
          const done = await changeCampaign(db, campaign.id, {
            from: ["active"],
            to: "completed",
            by: "engine",
            reason: "No repository it covers is left to open a pull request for.",
            at: options.now(),
          });
          if (done) {
            await audit(db, { actor: "engine", action: "campaign.complete", resourceType: "campaign", resourceId: String(campaign.id) });
            result.campaignsCompleted.push(campaign.id);
          }
        }
      }
    }
  }
  return result;
}
