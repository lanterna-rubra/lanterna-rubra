import { type ChangeOperation, type ChangeSet, resolveChangeSet, type ResolvedChanges } from "./changes.ts";
import { OverlayContent } from "./content/overlay.ts";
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
}

/**
 * Produce a verified fix for one recipe.
 *
 * The fix is always generated against the given content, and it is only returned when the check —
 * and everything the check depends on — passes with the change set laid over that content. Nothing
 * is ever written; applying the change set is the caller's business.
 */
export async function generateFix(options: FixOptions): Promise<FixResult> {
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
  const reject = (reason: string): FixResult => ({ status: "rejected", recipeId, reason, outcome, logs });

  const payload = payloads.get(recipeId);
  const failure = results.get(recipeId) as FailResult | undefined;
  if (!payload || !failure) return reject("internal error: the failing result is missing");

  // 1. Run the recipe's fix. It can only record operations; it cannot write anything.
  const operations: ChangeOperation[] = [];
  const transport = makeTransport(options.transport, hostFor(recipe, options));
  const ctx = createFixContext(payload, transport, logs, recipe.dependsOn, operations);
  let description: FixDescription;
  try {
    description = await recipe.fix(ctx, failure);
  } catch (error) {
    return reject(`The fix threw: ${errorMessage(error)}`);
  }
  if (options.transport === "loopback") description = roundTrip(description);
  if (
    typeof description?.title !== "string" ||
    description.title.trim() === "" ||
    typeof description.body !== "string" ||
    description.body.trim() === ""
  ) {
    return reject("The fix must return a non-empty title and body for its pull request");
  }

  // 2. Validate the change set and compute its net effect.
  const changeSet: ChangeSet = options.transport === "loopback" ? roundTrip({ operations }) : { operations };
  let changes: ResolvedChanges;
  try {
    changes = await resolveChangeSet(options.content, changeSet);
  } catch (error) {
    return reject(errorMessage(error));
  }

  // 3. Verify: with the change set laid over the content, the check and all of its dependencies
  //    must pass. A fix cannot succeed by breaking the recipe it depends on.
  const verification = await evaluateRepository({
    ...options,
    content: new OverlayContent(options.content, changes),
    select: [recipeId],
  });
  // Dependencies first, so that the root cause is what gets reported.
  const toVerify = [...dependencyClosure(options.recipes, [recipeId])].filter((id) => id !== recipeId).sort();
  for (const id of [...toVerify, recipeId]) {
    const verified = verification.outcomes.find((entry) => entry.recipeId === id);
    if (verified?.status !== "pass") {
      const detail = verified?.message ?? verified?.error?.message;
      const subject = id === recipeId ? "the check" : `its dependency "${id}"`;
      return reject(
        `Fix rejected: with the change set applied, ${subject} reports ${verified?.status ?? "nothing"} instead of pass${detail ? ` (${detail})` : ""}`,
      );
    }
  }

  return { status: "fixed", recipeId, title: description.title, body: description.body, changeSet, changes, outcome, logs };
}
