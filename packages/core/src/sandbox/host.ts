import { errorMessage } from "../errors.ts";
import type { ErrorKind, RecipeOutcome, SkippedRecipe } from "../executor.ts";
import { type DependencyResult, type Evidence, type Severity, type Status, STATUSES } from "../model/index.ts";
import type { ContextTransport } from "../transport.ts";
import { decodeMessage, encodeMessage, type FromSandbox, type SandboxFix, type SandboxJob, type ToSandbox } from "./protocol.ts";

/** A started sandbox process, as the driver sees it. */
export interface SandboxProcess {
  /** Send one line. Must not throw when the process is gone. */
  write(line: string): void;
  /** Lines the process prints. Ends when the process exits. */
  lines: AsyncIterable<string>;
  kill(): void;
  /** Resident memory of the process, when it can be measured. */
  memoryBytes?(): Promise<number | undefined>;
  /** The last output that was not part of the protocol, for diagnostics. */
  diagnostics?(): string;
}

/** What the worker knows about a recipe from the catalog version. The sandbox is not asked. */
export interface TrustedRecipeInfo {
  version: string;
  title: string;
  severity: Severity;
  category?: string;
  docsUrl?: string;
  fixAvailable: boolean;
}

export interface SandboxRunOptions {
  job: SandboxJob;
  spawn(): SandboxProcess | Promise<SandboxProcess>;
  /** The trusted side of a recipe's context calls. */
  transportFor(recipeId: string): ContextTransport;
  recipes: ReadonlyMap<string, TrustedRecipeInfo>;
  /** Wall-clock limit for one recipe. The process is killed when it is exceeded. */
  recipeTimeoutMs: number;
  /** Wall-clock limit for the whole job. */
  jobTimeoutMs: number;
  /** How long a process may take to announce itself. */
  startupTimeoutMs?: number;
  memoryLimitBytes?: number;
  memoryPollMs?: number;
  /** Cap on what a single outcome may carry as dependency data. */
  maxDataBytes?: number;
}

export interface SandboxRunResult {
  outcomes: RecipeOutcome[];
  skipped: SkippedRecipe[];
  /** How many times a process had to be replaced. */
  restarts: number;
  /** Set when the job could not be completed as a whole. */
  failure?: string;
  /** In a fix job: what the fix produced. Untrusted, and absent when the fix never reported. */
  fix?: SandboxFix;
  /** In a fix job: why the fix never reported — it ran out of time or memory, or took its process down. */
  fixFailure?: string;
  /** Processes that were ended from outside: for running out of time, or of memory. */
  ended?: { time: number; memory: number };
}

const GRACE_MS = 2_000;
type StopReason = "done" | "recipe_timeout" | "job_timeout" | "memory" | "exit" | "fatal" | "startup";

/**
 * Drive a scan job through sandbox processes.
 *
 * A recipe that hangs, exhausts memory or takes its process down costs that recipe an `error`;
 * a fresh process then continues with the rest, starting from the results already obtained.
 */
export async function runInSandbox(options: SandboxRunOptions): Promise<SandboxRunResult> {
  const expected = new Set(options.job.select);
  const outcomes: RecipeOutcome[] = [];
  const reported = new Set<string>();
  const known: Record<string, DependencyResult> = { ...options.job.known };
  let skipped: SkippedRecipe[] = [];
  let fix: SandboxFix | undefined;
  let fixFailure: string | undefined;
  let restarts = 0;
  let barrenStarts = 0;
  const ended = { time: 0, memory: 0 };
  const jobDeadline = Date.now() + options.jobTimeoutMs;
  const maxData = options.maxDataBytes ?? 1024 * 1024;

  const record = (outcome: RecipeOutcome) => {
    known[outcome.recipeId] = { status: outcome.status, data: outcome.data };
    if (!expected.has(outcome.recipeId) || reported.has(outcome.recipeId)) return;
    reported.add(outcome.recipeId);
    outcomes.push(outcome);
  };

  const synthesize = (recipeId: string, kind: ErrorKind, message: string): RecipeOutcome => {
    const info = options.recipes.get(recipeId);
    const outcome: RecipeOutcome = {
      recipeId,
      version: info?.version ?? "",
      title: info?.title ?? recipeId,
      severity: info?.severity ?? "low",
      status: "error",
      evidence: [],
      error: { kind, message },
      fixAvailable: info?.fixAvailable ?? false,
      logs: [],
      durationMs: 0,
    };
    if (info?.category !== undefined) outcome.category = info.category;
    if (info?.docsUrl !== undefined) outcome.docsUrl = info.docsUrl;
    return outcome;
  };

  /** Keep what the sandbox may decide; take everything else from the catalog. */
  const sanitize = (raw: RecipeOutcome): RecipeOutcome | undefined => {
    if (typeof raw !== "object" || raw === null || typeof raw.recipeId !== "string") return undefined;
    const info = options.recipes.get(raw.recipeId);
    if (!info) return undefined;
    if (!STATUSES.includes(raw.status as Status) || raw.status === "exempt") return undefined;
    const outcome = synthesize(raw.recipeId, "exception", "");
    delete outcome.error;
    outcome.status = raw.status;
    if (typeof raw.message === "string") outcome.message = raw.message;
    if (Array.isArray(raw.evidence)) {
      outcome.evidence = raw.evidence
        .filter((item): item is Evidence => typeof item === "object" && item !== null && typeof item.detail === "string")
        .map((item) => {
          const evidence: Evidence = { detail: item.detail };
          if (typeof item.path === "string") evidence.path = item.path;
          if (typeof item.line === "number") evidence.line = item.line;
          return evidence;
        });
    }
    if (raw.evidenceTruncated) outcome.evidenceTruncated = true;
    if (Array.isArray(raw.blockedBy)) outcome.blockedBy = raw.blockedBy.filter((id) => typeof id === "string");
    if (raw.error && typeof raw.error.message === "string") {
      outcome.error = { kind: raw.error.kind ?? "exception", message: raw.error.message };
    }
    if (Array.isArray(raw.logs)) outcome.logs = raw.logs.slice(0, 200);
    if (typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)) outcome.durationMs = raw.durationMs;
    if (raw.data !== undefined) {
      if (JSON.stringify(raw.data).length <= maxData) outcome.data = raw.data;
      else outcome.logs.push({ level: "warn", message: `data handed to dependents was dropped: larger than ${maxData} bytes` });
    }
    return outcome;
  };

  const remaining = () => options.job.select.filter((id) => !reported.has(id));

  while (remaining().length > 0) {
    if (Date.now() >= jobDeadline) break;

    let child: SandboxProcess;
    try {
      child = await options.spawn();
    } catch (error) {
      return { outcomes, skipped, restarts, failure: `The sandbox process could not be started: ${errorMessage(error)}` };
    }

    let current: string | undefined;
    let fixing: string | undefined;
    let progressed = false;
    let stop: StopReason | undefined;
    let fatal = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    const halt = (reason: StopReason) => {
      if (stop !== undefined) return;
      stop = reason;
      clearTimeout(timer);
      clearInterval(poll);
      child.kill();
    };
    const arm = (ms: number, reason: StopReason) => {
      clearTimeout(timer);
      const untilJobDeadline = jobDeadline - Date.now();
      timer =
        untilJobDeadline <= ms ? setTimeout(() => halt("job_timeout"), Math.max(0, untilJobDeadline)) : setTimeout(() => halt(reason), ms);
    };
    const send = (message: ToSandbox) => child.write(encodeMessage(message));

    if (options.memoryLimitBytes !== undefined && child.memoryBytes) {
      const limit = options.memoryLimitBytes;
      poll = setInterval(async () => {
        const used = await child.memoryBytes?.().catch(() => undefined);
        if (used !== undefined && used > limit) halt("memory");
      }, options.memoryPollMs ?? 250);
    }

    arm(options.startupTimeoutMs ?? 30_000, "startup");
    try {
      for await (const line of child.lines) {
        if (stop !== undefined) break;
        const message = decodeMessage<FromSandbox>(line);
        if (!message) continue;
        if (message.t === "ready") {
          send({ t: "job", job: { ...options.job, known, select: remaining() } });
          // Loading the recipes is part of start-up; the per-recipe clock starts with `start`.
          arm(options.startupTimeoutMs ?? 30_000, "startup");
        } else if (message.t === "start") {
          if (typeof message.recipeId !== "string" || !options.recipes.has(message.recipeId)) continue;
          current = message.recipeId;
          arm(options.recipeTimeoutMs + GRACE_MS, "recipe_timeout");
        } else if (message.t === "outcome") {
          const outcome = sanitize(message.outcome);
          if (!outcome) continue;
          record(outcome);
          progressed = true;
          if (current === outcome.recipeId) current = undefined;
          // Between recipes the sandbox only sorts out dependencies; it must not take long.
          arm(options.startupTimeoutMs ?? 30_000, "startup");
        } else if (message.t === "fixing") {
          if (message.recipeId !== options.job.fix) continue;
          current = undefined;
          fixing = message.recipeId;
          arm(options.recipeTimeoutMs + GRACE_MS, "recipe_timeout");
        } else if (message.t === "fix") {
          const reported = message.fix;
          if (typeof reported !== "object" || reported === null || reported.recipeId !== options.job.fix) continue;
          fix = reported;
          fixing = undefined;
          arm(options.startupTimeoutMs ?? 30_000, "startup");
        } else if (message.t === "call") {
          const { id, recipeId, method, args } = message;
          if (typeof id !== "number" || typeof method !== "string" || !Array.isArray(args) || !options.recipes.has(recipeId)) continue;
          void (async () => {
            try {
              send({ t: "result", id, ok: true, value: await options.transportFor(recipeId).call(method, args) });
            } catch (error) {
              const name = error instanceof Error ? error.name : "Error";
              send({ t: "result", id, ok: false, error: { name, message: error instanceof Error ? error.message : String(error) } });
            }
          })();
        } else if (message.t === "done") {
          if (Array.isArray(message.skipped)) skipped = message.skipped;
          halt("done");
        } else if (message.t === "fatal") {
          fatal = String(message.message);
          halt("fatal");
        }
      }
    } catch (error) {
      fatal = errorMessage(error);
    }
    if (stop === undefined) halt("exit");
    clearTimeout(timer);
    clearInterval(poll);
    if (stop === "recipe_timeout" || stop === "job_timeout" || stop === "startup") ended.time++;
    else if (stop === "memory") ended.memory++;

    if (stop === "done") break;
    if (fixing !== undefined) {
      // A fix is not tried twice: whatever stopped it would stop it again.
      const why: Record<Exclude<StopReason, "done">, string> = {
        recipe_timeout: `did not finish within ${options.recipeTimeoutMs} ms and was stopped`,
        job_timeout: "was stopped when the job reached its time limit",
        memory: `exceeded the memory limit of ${options.memoryLimitBytes} bytes and was stopped`,
        exit: "took its process down",
        fatal: `failed: ${fatal}`,
        startup: "did not finish and was stopped",
      };
      fixFailure = `The fix of "${fixing}" ${why[stop as Exclude<StopReason, "done">]}`;
      break;
    }
    if (stop === "job_timeout") break;

    restarts++;
    const detail = child.diagnostics?.().trim();
    const suffix = detail ? ` Last output: ${detail.slice(-500)}` : "";
    if (current !== undefined && !reported.has(current)) {
      const info: Record<Exclude<StopReason, "done" | "job_timeout">, [ErrorKind, string]> = {
        recipe_timeout: ["timeout", `Recipe "${current}" timed out after ${options.recipeTimeoutMs} ms and was stopped`],
        memory: ["exception", `Recipe "${current}" exceeded the memory limit of ${options.memoryLimitBytes} bytes and was stopped`],
        exit: ["exception", `The sandbox process ended while recipe "${current}" was running.${suffix}`],
        fatal: ["exception", `The sandbox failed while recipe "${current}" was running: ${fatal}`],
        startup: ["timeout", `Recipe "${current}" did not finish and was stopped`],
      };
      const [kind, message] = info[stop as Exclude<StopReason, "done" | "job_timeout">];
      record(synthesize(current, kind, message));
      barrenStarts = 0;
      continue;
    }
    // The process died outside any recipe. Try once more; a second time with no progress means
    // the sandbox itself is broken, and retrying forever would help nobody.
    barrenStarts = progressed ? 0 : barrenStarts + 1;
    if (barrenStarts >= 2) {
      const why = stop === "memory" ? "exceeded the memory limit" : stop === "fatal" ? fatal : `stopped (${stop})`;
      return { outcomes, skipped, restarts, ended, failure: `The sandbox process ${why} before evaluating a recipe.${suffix}` };
    }
  }

  const left = remaining();
  if (left.length > 0) {
    const timedOut = Date.now() >= jobDeadline;
    for (const id of left) {
      // What the sandbox itself declined to run (missing inputs) is not an error.
      if (skipped.some((item) => item.recipeId === id)) continue;
      record(
        synthesize(
          id,
          timedOut ? "timeout" : "exception",
          timedOut
            ? `The job exceeded its time limit of ${options.jobTimeoutMs} ms before this recipe ran`
            : "The sandbox finished without evaluating this recipe",
        ),
      );
    }
  }
  const result: SandboxRunResult = { outcomes, skipped, restarts, ended };
  if (fix !== undefined) result.fix = fix;
  if (fixFailure !== undefined) result.fixFailure = fixFailure;
  return result;
}

/**
 * A sandbox "process" that runs in this one, speaking the same protocol over in-memory queues.
 * It isolates nothing; it exists so that the protocol can be exercised without starting a process.
 */
export function inMemorySandbox(run: (io: { input: AsyncIterable<string>; write(line: string): void }) => Promise<void>): SandboxProcess {
  const toChild = lineQueue();
  const fromChild = lineQueue();
  void run({ input: toChild.lines, write: (line) => fromChild.push(line) }).finally(() => fromChild.close());
  return {
    write: (line) => toChild.push(line),
    lines: fromChild.lines,
    kill: () => {
      toChild.close();
      fromChild.close();
    },
  };
}

function lineQueue(): { push(line: string): void; close(): void; lines: AsyncIterable<string> } {
  const buffered: string[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  return {
    push(line) {
      if (closed) return;
      buffered.push(line);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    lines: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (buffered.length > 0) yield buffered.shift() as string;
          if (closed) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
      },
    },
  };
}
