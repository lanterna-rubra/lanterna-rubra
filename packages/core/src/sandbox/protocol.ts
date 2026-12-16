import type { RecipeOutcome, SkippedRecipe } from "../executor.ts";
import type { DependencyResult, InputKind, RepoInfo } from "../model/index.ts";

/**
 * The messages exchanged between a worker and the sandbox process it starts for one scan job.
 * One JSON document per line, each line starting with `LINE_PREFIX`; anything else on the
 * channel is noise (a recipe printing to standard output) and is ignored.
 *
 * Everything the sandbox sends is untrusted: recipe code runs in that process and could write to
 * the channel itself. The worker validates each message and decides what a recipe may reach.
 */
export const LINE_PREFIX = "@lr ";

export type SandboxRecipeKind = "code" | "yaml" | "standard";

export interface SandboxRecipeSpec {
  id: string;
  kind: SandboxRecipeKind;
  /** The bundle of a code recipe or the document of a declarative one. Absent for standard recipes. */
  source?: string;
}

export interface SandboxJob {
  repo: RepoInfo;
  /** Every recipe that may run: the selected ones and what they depend on. */
  recipes: SandboxRecipeSpec[];
  /** Recipes to evaluate. Their dependencies run too unless they are in `known`. */
  select: string[];
  params: Record<string, unknown>;
  /** Results obtained before this process started. */
  known: Record<string, DependencyResult>;
  /** ISO timestamp recipes see as "now". */
  now: string;
  timeoutMs: number;
  inputs: InputKind[];
}

export type ToSandbox =
  | { t: "job"; job: SandboxJob }
  | { t: "result"; id: number; ok: true; value: unknown }
  | { t: "result"; id: number; ok: false; error: { name: string; message: string } };

export type FromSandbox =
  | { t: "ready" }
  | { t: "start"; recipeId: string }
  | { t: "outcome"; outcome: RecipeOutcome }
  | { t: "call"; id: number; recipeId: string; method: string; args: unknown[] }
  | { t: "done"; skipped: SkippedRecipe[] }
  | { t: "fatal"; message: string };

export function encodeMessage(message: ToSandbox | FromSandbox): string {
  return `${LINE_PREFIX}${JSON.stringify(message)}`;
}

/** The message on a line, or undefined when the line is not part of the protocol. */
export function decodeMessage<T extends ToSandbox | FromSandbox>(line: string): T | undefined {
  if (!line.startsWith(LINE_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(line.slice(LINE_PREFIX.length)) as T;
    return typeof parsed === "object" && parsed !== null && typeof (parsed as { t?: unknown }).t === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}
