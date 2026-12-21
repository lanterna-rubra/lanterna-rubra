import { EngineError, errorMessage } from "../errors.ts";
import { type EvaluateOptions, evaluateRepository, type RecipeOutcome } from "../executor.ts";
import { produceFix } from "../fix.ts";
import { type DependencyResult, qualifyRecipe, type Recipe, splitRecipeId } from "../model/index.ts";
import type { ContextTransport } from "../transport.ts";
import {
  decodeMessage,
  encodeMessage,
  type FromSandbox,
  type SandboxHardening,
  type SandboxJob,
  type SandboxRecipeSpec,
  type ToSandbox,
} from "./protocol.ts";

export interface SandboxChildOptions {
  /** Lines arriving from the worker. */
  input: AsyncIterable<string>;
  /** Send one line to the worker. */
  write(line: string): void;
  /** Turn a recipe specification into something that can run. */
  resolveRecipe(spec: SandboxRecipeSpec): Promise<Recipe> | Recipe;
  /** What the process did to itself before this; passed on to the worker when it reports ready. */
  hardening?: SandboxHardening;
}

/**
 * The sandbox side of a scan job: load the job's recipes, evaluate them in dependency order, and
 * ask the worker for everything a recipe reads. Holds no credentials and no data of its own.
 */
export async function runSandboxChild(options: SandboxChildOptions): Promise<void> {
  const send = (message: FromSandbox) => options.write(encodeMessage(message));
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let nextCall = 1;
  let job: SandboxJob | undefined;
  let resolveJob: (job: SandboxJob) => void = () => {};
  const jobArrived = new Promise<SandboxJob>((resolve) => {
    resolveJob = resolve;
  });

  // Read the channel for as long as the process lives: answers to context calls arrive on it.
  const reading = (async () => {
    for await (const line of options.input) {
      const message = decodeMessage<ToSandbox>(line);
      if (!message) continue;
      if (message.t === "job") {
        if (!job) {
          job = message.job;
          resolveJob(job);
        }
      } else if (message.t === "result") {
        const waiter = pending.get(message.id);
        if (!waiter) continue;
        pending.delete(message.id);
        if (message.ok) waiter.resolve(message.value);
        else waiter.reject(new EngineError(message.error.name, message.error.message));
      }
    }
    // The worker went away: nothing a recipe is waiting for will ever arrive.
    for (const waiter of pending.values()) waiter.reject(new EngineError("ChannelClosedError", "The worker closed the channel"));
    pending.clear();
  })();

  send(options.hardening === undefined ? { t: "ready" } : { t: "ready", hardening: options.hardening });
  const received = await Promise.race([jobArrived, reading.then(() => undefined)]);
  if (!received) return;

  try {
    const known: Record<string, DependencyResult> = { ...received.known };
    const recipes: Recipe[] = [];
    for (const spec of received.recipes) {
      if (spec.id in known) continue;
      try {
        // A package's recipe is stored as its package wrote it; the catalog knows it by its namespace as well.
        const { namespace } = splitRecipeId(spec.id);
        const resolved = await options.resolveRecipe(spec);
        const recipe = namespace === undefined ? resolved : qualifyRecipe(resolved, namespace);
        if (recipe.id !== spec.id) throw new Error(`it defines recipe "${resolved.id}"`);
        recipes.push(recipe);
      } catch (error) {
        // A recipe that cannot be loaded is an error for that recipe only; what depends on it is blocked.
        known[spec.id] = { status: "error", data: undefined };
        const outcome: RecipeOutcome = {
          recipeId: spec.id,
          version: "",
          title: spec.id,
          severity: "low",
          status: "error",
          evidence: [],
          error: { kind: "exception", message: `Recipe "${spec.id}" could not be loaded: ${errorMessage(error)}` },
          fixAvailable: false,
          logs: [],
          durationMs: 0,
        };
        if (received.select.includes(spec.id)) send({ t: "outcome", outcome });
      }
    }

    const transportFor = (recipe: Recipe): ContextTransport => ({
      call(method, args) {
        const id = nextCall++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          send({ t: "call", id, recipeId: recipe.id, method, args });
        });
      },
    });

    const evaluation: EvaluateOptions = {
      recipes,
      // Unused: every context call goes to the worker.
      content: { list: async () => [], has: async () => false, read: async () => "" },
      repo: received.repo,
      select: received.select.filter((id) => !(id in known)),
      params: received.params,
      fakeDeps: known,
      now: new Date(received.now),
      timeoutMs: received.timeoutMs,
      availableInputs: received.inputs,
      availableSecrets: Array.isArray(received.secrets) ? received.secrets : [],
      transportFor,
      onStart: (recipeId) => send({ t: "start", recipeId }),
      onOutcome: (outcome) => send({ t: "outcome", outcome }),
    };
    if (received.fix !== undefined) {
      const recipeId = received.fix;
      if (recipes.some((recipe) => recipe.id === recipeId)) {
        const { select: _select, ...options } = evaluation;
        const produced = await produceFix({ ...options, recipeId, onFixing: (id) => send({ t: "fixing", recipeId: id }) });
        send({
          t: "fix",
          fix:
            produced.status === "produced"
              ? {
                  recipeId,
                  status: "produced",
                  title: produced.title,
                  body: produced.body,
                  operations: produced.operations,
                  logs: produced.logs,
                }
              : produced.status === "threw"
                ? { recipeId, status: "threw", reason: produced.reason, logs: produced.logs }
                : { recipeId, status: produced.status },
        });
      }
      send({ t: "done", skipped: [] });
      return;
    }
    const report = await evaluateRepository(evaluation);
    send({ t: "done", skipped: report.skipped });
  } catch (error) {
    send({ t: "fatal", message: errorMessage(error) });
  }
}
