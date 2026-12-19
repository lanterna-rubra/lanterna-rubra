import { type ChangeOperation, type ChangeSet, resolveChangeSet, type ResolvedChanges } from "./changes.ts";
import { OverlayContent } from "./content/overlay.ts";
import type { ContentSource } from "./content/types.ts";
import { createFixContext, type LogEntry } from "./context.ts";
import { errorMessage } from "./errors.ts";
import {
  type EvaluateOptions,
  evaluateRepository,
  evaluateWithInternals,
  hostFor,
  makeTransport,
  type RecipeOutcome,
  type SkippedRecipe,
} from "./executor.ts";
import { dependencyClosure } from "./graph.ts";
import type { FailResult, FixDescription } from "./model/index.ts";
import { redactValue } from "./redact.ts";
import { holdsSecret, type Mask, secretMask } from "./secrets.ts";
import { roundTrip } from "./transport.ts";

export type FixResult =
  /** A change set was produced and verified: with it applied, the check passes. */
  | {
      status: "fixed";
      recipeId: string;
      title: string;
      body: string;
      changeSet: ChangeSet;
      /** Net effect per path: new content, or null for a deleted file. */
      changes: ResolvedChanges;
      outcome: RecipeOutcome;
      logs: LogEntry[];
    }
  /** The recipe is not failing, so there is nothing to fix. */
  | { status: "not_failing"; recipeId: string; outcome: RecipeOutcome }
  /** The recipe fails but does not implement a fix. */
  | { status: "no_fix"; recipeId: string; outcome: RecipeOutcome }
  /** The recipe could not be evaluated in this environment. */
  | { status: "skipped"; recipeId: string; skipped: SkippedRecipe }
  /** The fix ran but was discarded: it threw, produced an invalid change set, or did not make the check pass. */
  | { status: "rejected"; recipeId: string; reason: string; outcome: RecipeOutcome; logs: LogEntry[] };

export interface FixOptions extends Omit<EvaluateOptions, "select"> {
  recipeId: string;
  /** Called when the check has failed and the recipe's fix is about to run. */
  onFixing?: (recipeId: string) => void;
}

/**
 * What came of asking a recipe for its fix, before anything about it was checked. The title,
 * the body and the operations are the recipe's word and nothing more: in a sandbox they cross
 * to the worker as they are, and it is `verifyFix` that decides what they are worth.
 */
export type ProducedFix =
  | { status: "produced"; recipeId: string; outcome: RecipeOutcome; title: unknown; body: unknown; operations: unknown; logs: LogEntry[] }
  | { status: "not_failing"; recipeId: string; outcome: RecipeOutcome }
  | { status: "no_fix"; recipeId: string; outcome: RecipeOutcome }
  | { status: "skipped"; recipeId: string; skipped: SkippedRecipe }
  | { status: "threw"; recipeId: string; outcome: RecipeOutcome; reason: string; logs: LogEntry[] };

/**
 * Evaluate a recipe and, only if it fails, run its fix. The fix can record operations and
 * nothing else: it writes nowhere.
 */
export async function produceFix(options: FixOptions): Promise<ProducedFix> {
  const { recipeId } = options;
  const recipe = options.recipes.find((candidate) => candidate.id === recipeId);
  if (!recipe) throw new Error(`Unknown recipe "${recipeId}"`);

  const { report, payloads, results } = await evaluateWithInternals({ ...options, select: [recipeId] });
  const skipped = report.skipped.find((entry) => entry.recipeId === recipeId);
  if (skipped) return { status: "skipped", recipeId, skipped };
  const outcome = report.outcomes.find((entry) => entry.recipeId === recipeId) as RecipeOutcome;
  if (outcome.status !== "fail") return { status: "not_failing", recipeId, outcome };
  if (typeof recipe.fix !== "function") return { status: "no_fix", recipeId, outcome };

  const logs: LogEntry[] = [];
  const payload = payloads.get(recipeId);
  const failure = results.get(recipeId) as FailResult | undefined;
  if (!payload || !failure) return { status: "threw", recipeId, outcome, reason: "internal error: the failing result is missing", logs };

  const operations: ChangeOperation[] = [];
  const transport = options.transportFor?.(recipe) ?? makeTransport(options.transport, hostFor(recipe, options));
  const ctx = createFixContext(payload, transport, logs, recipe.dependsOn, operations);
  options.onFixing?.(recipeId);
  let description: FixDescription;
  try {
    description = await recipe.fix(ctx, failure);
  } catch (error) {
    return { status: "threw", recipeId, outcome, reason: `The fix threw: ${errorMessage(error)}`, logs };
  }
  return { status: "produced", recipeId, outcome, title: description?.title, body: description?.body, operations, logs };
}

/** What a change set may not be, beyond what `resolveChangeSet` refuses on its own. */
export interface ChangeSetLimits {
  /** The most files a change set may touch. */
  maxFiles?: number;
  /** The most content it may write, in bytes of UTF-8. */
  maxBytes?: number;
  /** Why a path may not be touched, or undefined when it may. */
  forbidden?(path: string): string | undefined;
}

export interface VerifyFixOptions {
  recipeId: string;
  /** Everything the recipe depends on, directly or not. */
  dependencies: readonly string[];
  /** The content the fix was produced against. */
  content: ContentSource;
  title: unknown;
  body: unknown;
  operations: unknown;
  /** Evaluate the recipe and what it depends on over the given content. */
  evaluate(content: ContentSource): Promise<readonly RecipeOutcome[]>;
  limits?: ChangeSetLimits;
  /**
   * A mask of the secrets handed to recipes. A change that holds the value of one is refused —
   * it would be written to a repository — and the title and the body are masked.
   */
  mask?: Mask;
}

export type VerifiedFix =
  { ok: true; title: string; body: string; changeSet: ChangeSet; changes: ResolvedChanges } | { ok: false; reason: string };

/**
 * Decide whether what a fix produced may be used: a title and a body, a valid change set within
 * the limits, and — with it laid over the content — a check that passes together with
 * everything it depends on. A fix cannot succeed by breaking the recipe it is built on.
 */
export async function verifyFix(options: VerifyFixOptions): Promise<VerifiedFix> {
  const { recipeId, title, body } = options;
  const reject = (reason: string): VerifiedFix => ({ ok: false, reason });
  if (typeof title !== "string" || title.trim() === "" || typeof body !== "string" || body.trim() === "")
    return reject("The fix must return a non-empty title and body for its pull request");

  const changeSet = { operations: options.operations } as ChangeSet;
  let changes: ResolvedChanges;
  try {
    changes = await resolveChangeSet(options.content, changeSet);
  } catch (error) {
    return reject(errorMessage(error));
  }
  const limits = options.limits ?? {};
  if (limits.maxFiles !== undefined && changes.size > limits.maxFiles)
    return reject(`The fix changes ${changes.size} files; the limit is ${limits.maxFiles}`);
  let bytes = 0;
  for (const [path, content] of changes) {
    const why = limits.forbidden?.(path);
    if (why !== undefined) return reject(`The fix touches ${path}: ${why}`);
    if (content !== null) bytes += Buffer.byteLength(content);
    if (options.mask && holdsSecret(path, options.mask)) return reject("The fix names a file after the value of a secret");
    if (options.mask && content !== null && holdsSecret(content, options.mask))
      return reject(`The fix writes the value of a secret into ${path}`);
  }
  if (limits.maxBytes !== undefined && bytes > limits.maxBytes)
    return reject(`The fix writes ${bytes} bytes; the limit is ${limits.maxBytes}`);

  const verification = await options.evaluate(new OverlayContent(options.content, changes));
  // Dependencies first, so that the root cause is what gets reported.
  const toVerify = [...options.dependencies].filter((id) => id !== recipeId).sort();
  for (const id of [...toVerify, recipeId]) {
    const verified = verification.find((entry) => entry.recipeId === id);
    if (verified?.status !== "pass") {
      const detail = verified?.message ?? verified?.error?.message;
      const subject = id === recipeId ? "the check" : `its dependency "${id}"`;
      return reject(
        `Fix rejected: with the change set applied, ${subject} reports ${verified?.status ?? "nothing"} instead of pass${detail ? ` (${detail})` : ""}`,
      );
    }
  }
  return {
    ok: true,
    title: options.mask ? options.mask(title) : title,
    body: options.mask ? options.mask(body) : body,
    changeSet,
    changes,
  };
}

/**
 * Produce a verified fix for one recipe.
 *
 * The fix is always generated against the given content, and it is only returned when the check —
 * and everything the check depends on — passes with the change set laid over that content. Nothing
 * is ever written; applying the change set is the caller's business.
 */
export async function generateFix(options: FixOptions & { limits?: ChangeSetLimits }): Promise<FixResult> {
  const { recipeId } = options;
  const produced = await produceFix(options);
  if (produced.status === "skipped" || produced.status === "not_failing" || produced.status === "no_fix") return produced;
  const { outcome } = produced;
  // The values held here are kept out of what is reported, as they are out of the outcome.
  const mask = options.secrets && Object.keys(options.secrets).length > 0 ? secretMask(Object.values(options.secrets)) : undefined;
  const logs = mask ? produced.logs.map((entry) => redactValue(entry, mask)) : produced.logs;
  if (produced.status === "threw")
    return { status: "rejected", recipeId, reason: mask ? mask(produced.reason) : produced.reason, outcome, logs };

  const loopback = options.transport === "loopback";
  const description = loopback ? roundTrip({ title: produced.title, body: produced.body }) : produced;
  const verified = await verifyFix({
    recipeId,
    dependencies: [...dependencyClosure(options.recipes, [recipeId])],
    content: options.content,
    title: description.title,
    body: description.body,
    operations: loopback ? roundTrip(produced.operations) : produced.operations,
    evaluate: async (content) => (await evaluateRepository({ ...options, content, select: [recipeId] })).outcomes,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(mask ? { mask } : {}),
  });
  if (!verified.ok) return { status: "rejected", recipeId, reason: verified.reason, outcome, logs };
  return {
    status: "fixed",
    recipeId,
    title: verified.title,
    body: verified.body,
    changeSet: verified.changeSet,
    changes: verified.changes,
    outcome,
    logs,
  };
}
