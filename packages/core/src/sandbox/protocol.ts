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

export type SandboxRecipeKind = "code" | "yaml";

export interface SandboxRecipeSpec {
  id: string;
  kind: SandboxRecipeKind;
  /** The bundle of a code recipe or the document of a declarative one. */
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
  /**
   * The names of the secrets the worker holds. Names alone: a value crosses only when a recipe
   * that declares the secret asks for it.
   */
  secrets?: string[];
  /**
   * A fix job: evaluate this recipe — it is the one in `select` — and, if it fails, run its fix
   * and report what it produced. The sandbox verifies nothing; the worker does.
   */
  fix?: string;
}

/**
 * What a recipe's fix produced, as the sandbox reports it. Untrusted in every field: the worker
 * checks the shape, the limits and — by evaluating again — whether it fixes anything.
 */
export interface SandboxFix {
  recipeId: string;
  status: "produced" | "not_failing" | "no_fix" | "skipped" | "threw";
  title?: unknown;
  body?: unknown;
  operations?: unknown;
  reason?: string;
  logs?: unknown;
}

export type ToSandbox =
  | { t: "job"; job: SandboxJob }
  | { t: "result"; id: number; ok: true; value: unknown }
  | { t: "result"; id: number; ok: false; error: { name: string; message: string } };

/** What a recipe process did to itself before it took a job. Told to the worker, for its log. */
export interface SandboxHardening {
  /** Other processes of its user cannot read its memory. */
  closed: { done: boolean; detail: string };
  /** It can open no file and start no program. */
  files: { done: boolean; detail: string };
  /** It can create no socket: no connection of its own, to anywhere. */
  network: { done: boolean; detail: string };
}

export type FromSandbox =
  | { t: "ready"; hardening?: SandboxHardening }
  | { t: "start"; recipeId: string }
  | { t: "outcome"; outcome: RecipeOutcome }
  | { t: "fixing"; recipeId: string }
  | { t: "fix"; fix: SandboxFix }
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
