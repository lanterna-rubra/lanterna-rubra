import type { Configuration } from "@lanterna-rubra/declarative";
import {
  changeFix,
  type Db,
  effectiveMode,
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

import type { Logger } from "./log.ts";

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
  options: { checkpoint(): void; pollMs: number; now(): Date; log: Logger },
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
  };
  const scope =
    (run.kind === "rescan" || run.kind === "fix") && run.params.repositoryId !== undefined ? { repositoryId: run.params.repositoryId } : {};

  // What became of the pull requests that are open. Reading them is the remediator's too:
  // nothing else in the installation talks to the provider about a pull request.
  if (result.mode === "read-write") {
    const open = await db
      .selectFrom("fix_attempt")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .where("state", "=", "open")
      .$if(scope.repositoryId !== undefined, (query) => query.where("repository_id", "=", scope.repositoryId as number))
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
  for (;;) {
    const rows = await db
      .selectFrom("fix_attempt")
      .select(["state", (eb) => eb.fn.countAll<number>().as("count")])
      .where("run_id", "=", run.id)
      .groupBy("state")
      .execute();
    result.fixes = Object.fromEntries(rows.map((row) => [row.state, Number(row.count)]));
    const waiting = rows.filter((row) => live.includes(row.state));
    if (waiting.length === 0) break;
    if (waiting.every((row) => row.state === "verified" || row.state === "delivering")) {
      // Verified, and nobody may deliver it now. It is delivered when somebody may.
      if (config.remediation.paused || (await isSwitched(db, PAUSE_SWITCH))) {
        result.left = "Remediation is paused: verified fixes wait to be delivered.";
        break;
      }
      if (!(await remediatorRunning(db))) {
        result.left = "No remediator is running: verified fixes wait to be delivered.";
        break;
      }
    }
    checkpoint();
    await sleep(pollMs);
  }
  return result;
}
