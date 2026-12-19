import type { ContentSource } from "./content/types.ts";
import { createCheckContext, type EvaluationPayload, type LogEntry } from "./context.ts";
import { errorMessage } from "./errors.ts";
import { dependencyClosure, topologicalOrder } from "./graph.ts";
import { createHost, type OrgDirectory } from "./host.ts";
import {
  type AppliesToSpec,
  type CheckContext,
  type CheckResult,
  type DependencyResult,
  describeInvalidResult,
  type Evidence,
  type InputKind,
  type NormalizedSettings,
  type Recipe,
  type RepoInfo,
  type Severity,
  type Status,
} from "./model/index.ts";
import { attributeMatches, repositoryAttributes } from "./policy.ts";
import { redactOutcome } from "./redact.ts";
import { secretMask, type Secrets } from "./secrets.ts";
import type { TemplateSource } from "./templates.ts";
import { type ContextTransport, loopbackTransport, roundTrip, type TransportMode } from "./transport.ts";

export const DEFAULT_CHECK_TIMEOUT_MS = 60_000;
export const MAX_EVIDENCE_BYTES = 64 * 1024;

export interface EvaluateOptions {
  /** The catalog. Dependencies of selected recipes must be present (or faked through `fakeDeps`). */
  recipes: readonly Recipe[];
  content: ContentSource;
  repo: RepoInfo;
  /** Evaluate only these recipes and what they depend on. Default: all. */
  select?: readonly string[];
  /** Parameter values by recipe id. Recipes without an entry use their defaults. */
  params?: Readonly<Record<string, unknown>>;
  /** Repository settings, when the environment can supply them. */
  settings?: NormalizedSettings;
  /** Organization directory, when the environment can supply it. */
  org?: OrgDirectory;
  templates?: TemplateSource;
  /** Whether recipes may make the outbound requests they declare. */
  allowNetwork?: boolean;
  /**
   * The secrets this environment holds, by name. A recipe is handed the ones it declares, and
   * their values are masked in every outcome.
   */
  secrets?: Secrets;
  /**
   * The names of the secrets that can be had here, when the values are held elsewhere — by the
   * worker a sandbox process asks. Default: the names of `secrets`.
   */
  availableSecrets?: readonly string[];
  /** Dependency results supplied from outside instead of being evaluated. Test support. */
  fakeDeps?: Readonly<Record<string, DependencyResult>>;
  transport?: TransportMode;
  timeoutMs?: number;
  now?: Date;
  fetch?: typeof fetch;
  /**
   * Where a recipe's context calls go, instead of the in-process host built from the options
   * above. This is how the sandbox process reaches the worker that holds the data.
   */
  transportFor?: (recipe: Recipe) => ContextTransport;
  /** Inputs this environment can supply. Default: derived from `settings`, `org` and `allowNetwork`. */
  availableInputs?: readonly InputKind[];
  /** Called just before a recipe's own code starts to run. */
  onStart?: (recipeId: string) => void;
  /** Called with each outcome as soon as it is known. */
  onOutcome?: (outcome: RecipeOutcome) => void;
}

/**
 * Why an evaluation ended in `error`. The first four are the recipe's doing; `provider` means
 * the repository could not be obtained, and `infrastructure` that the engine itself failed.
 */
export type ErrorKind = "exception" | "timeout" | "invalid_result" | "invalid_params" | "provider" | "infrastructure";

export interface RecipeOutcome {
  recipeId: string;
  version: string;
  title: string;
  severity: Severity;
  category?: string;
  docsUrl?: string;
  status: Status;
  message?: string;
  evidence: Evidence[];
  evidenceTruncated?: true;
  /** Data the recipe hands to its dependents. */
  data?: unknown;
  /** For `blocked` and dependency-driven `not_applicable`: the dependencies responsible. */
  blockedBy?: string[];
  error?: { kind: ErrorKind; message: string };
  fixAvailable: boolean;
  logs: LogEntry[];
  durationMs: number;
}

/** A recipe that was not evaluated because this environment cannot supply what it needs. */
export interface SkippedRecipe {
  recipeId: string;
  title: string;
  reason: "input_unavailable" | "secret_unavailable" | "dependency_skipped";
  missingInputs?: InputKind[];
  /** The secrets the recipe declares that are not set in this environment. */
  missingSecrets?: string[];
  dependency?: string;
}

export interface RepositoryReport {
  repo: RepoInfo;
  outcomes: RecipeOutcome[];
  skipped: SkippedRecipe[];
}

/** What the fixer needs in addition to the public report. */
export interface EvaluationInternals {
  report: RepositoryReport;
  payloads: Map<string, EvaluationPayload>;
  results: Map<string, CheckResult>;
}

class TimeoutError extends Error {}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(`timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function specApplies(spec: AppliesToSpec, ctx: CheckContext<unknown>): Promise<boolean> {
  const attributes = repositoryAttributes(ctx.repo);
  for (const [key, wanted] of Object.entries(spec.attributes ?? {})) {
    if (!attributeMatches(attributes[key], wanted)) return false;
  }
  if (spec.fileExists !== undefined) {
    const patterns = Array.isArray(spec.fileExists) ? spec.fileExists : [spec.fileExists];
    let found = false;
    for (const pattern of patterns) {
      if (await ctx.files.exists(pattern)) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function capEvidence(evidence: Evidence[]): { evidence: Evidence[]; truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(evidence)) <= MAX_EVIDENCE_BYTES) return { evidence, truncated: false };
  const kept: Evidence[] = [];
  let size = 2;
  for (const item of evidence) {
    const itemSize = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (size + itemSize > MAX_EVIDENCE_BYTES) break;
    kept.push(item);
    size += itemSize;
  }
  return { evidence: kept, truncated: true };
}

function resolveParams(recipe: Recipe, raw: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
  if (!recipe.params) return { ok: true, value: {} };
  try {
    const parsed = recipe.params.safeParse(raw ?? {});
    if (parsed.success) return { ok: true, value: parsed.data };
    const problems = parsed.error.issues.map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`);
    return { ok: false, message: `Invalid parameters for recipe "${recipe.id}": ${problems.join("; ")}` };
  } catch (error) {
    return { ok: false, message: `Parameter schema of recipe "${recipe.id}" failed: ${errorMessage(error)}` };
  }
}

export function makeTransport(mode: TransportMode | undefined, host: ContextTransport): ContextTransport {
  return mode === "loopback" ? loopbackTransport(host) : host;
}

export function hostFor(recipe: Recipe, options: EvaluateOptions): ContextTransport {
  return createHost({
    content: options.content,
    settings: options.settings,
    org: options.org,
    templates: options.templates,
    network: recipe.network,
    networkEnabled: options.allowNetwork ?? false,
    fetch: options.fetch,
    secrets: { declared: recipe.secrets, values: options.secrets ?? {} },
  });
}

/** Evaluate a repository against a catalog. Never throws for a problem in a single recipe. */
export async function evaluateRepository(options: EvaluateOptions): Promise<RepositoryReport> {
  return (await evaluateWithInternals(options)).report;
}

export async function evaluateWithInternals(options: EvaluateOptions): Promise<EvaluationInternals> {
  const fakeDeps = options.fakeDeps ?? {};
  const order = topologicalOrder(options.recipes, new Set(Object.keys(fakeDeps)));
  const selected = options.select ? dependencyClosure(options.recipes, options.select) : new Set(order.map((recipe) => recipe.id));
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const now = (options.now ?? new Date()).toISOString();
  const loopback = options.transport === "loopback";

  const available = new Set<InputKind>(options.availableInputs ?? ["content", "clock"]);
  if (!options.availableInputs) {
    if (options.settings) available.add("settings");
    if (options.org) available.add("org");
    if (options.allowNetwork) available.add("external");
  }
  const transportFor = options.transportFor ?? ((recipe: Recipe) => makeTransport(options.transport, hostFor(recipe, options)));
  const availableSecrets = new Set(options.availableSecrets ?? Object.keys(options.secrets ?? {}));
  // Where the values are held here, they are kept out of what is reported — as a worker keeps
  // them out of what it stores. Dependents are handed a recipe's data as it gave it.
  const mask = options.secrets && Object.keys(options.secrets).length > 0 ? secretMask(Object.values(options.secrets)) : undefined;

  // Raw status and data per recipe, as dependents see them.
  const known = new Map<string, DependencyResult>(Object.entries(fakeDeps));
  const skippedIds = new Set<string>();
  const outcomes: RecipeOutcome[] = [];
  const skipped: SkippedRecipe[] = [];
  const payloads = new Map<string, EvaluationPayload>();
  const results = new Map<string, CheckResult>();

  for (const recipe of order) {
    if (!selected.has(recipe.id) || recipe.id in fakeDeps) continue;

    const missingInputs = recipe.inputs.filter((input) => !available.has(input));
    if (missingInputs.length > 0) {
      skippedIds.add(recipe.id);
      skipped.push({ recipeId: recipe.id, title: recipe.title, reason: "input_unavailable", missingInputs });
      continue;
    }
    // A secret that is not set is the environment's to supply, like an input: the recipe is not
    // evaluated, and says nothing about the repository.
    const missingSecrets = recipe.secrets.filter((name) => !availableSecrets.has(name));
    if (missingSecrets.length > 0) {
      skippedIds.add(recipe.id);
      skipped.push({ recipeId: recipe.id, title: recipe.title, reason: "secret_unavailable", missingSecrets });
      continue;
    }
    const skippedDependency = recipe.dependsOn.find((dep) => skippedIds.has(dep));
    if (skippedDependency) {
      skippedIds.add(recipe.id);
      skipped.push({ recipeId: recipe.id, title: recipe.title, reason: "dependency_skipped", dependency: skippedDependency });
      continue;
    }

    const started = performance.now();
    const logs: LogEntry[] = [];
    const outcome: RecipeOutcome = {
      recipeId: recipe.id,
      version: recipe.version,
      title: recipe.title,
      severity: recipe.severity,
      status: "error",
      evidence: [],
      fixAvailable: typeof recipe.fix === "function",
      logs,
      durationMs: 0,
    };
    if (recipe.category !== undefined) outcome.category = recipe.category;
    if (recipe.docsUrl !== undefined) outcome.docsUrl = recipe.docsUrl;

    const finish = (status: Status, extra: Partial<RecipeOutcome> = {}) => {
      Object.assign(outcome, extra, { status, durationMs: Math.round(performance.now() - started) });
      known.set(recipe.id, { status, data: outcome.data });
      const reported = mask ? redactOutcome(outcome, mask) : outcome;
      outcomes.push(reported);
      options.onOutcome?.(reported);
    };
    const fail = (kind: ErrorKind, message: string) => finish("error", { error: { kind, message } });

    // 1. Provider restriction. A local checkout has no provider, so it is never excluded by one.
    if (recipe.providers && options.repo.provider !== "local" && !recipe.providers.includes(options.repo.provider)) {
      finish("not_applicable", { message: `Applies only to ${recipe.providers.join(", ")}` });
      continue;
    }

    // 2. Dependencies. A recipe runs only when every dependency passed.
    const notPassed = recipe.dependsOn.filter((dep) => known.get(dep)?.status !== "pass");
    if (notPassed.length > 0) {
      const blockers = notPassed.filter((dep) => known.get(dep)?.status !== "not_applicable");
      if (blockers.length > 0) {
        finish("blocked", { blockedBy: blockers, message: `Waiting for ${blockers.join(", ")} to pass` });
      } else {
        finish("not_applicable", { blockedBy: notPassed, message: `${notPassed.join(", ")} does not apply` });
      }
      continue;
    }

    // 3. Parameters.
    const params = resolveParams(recipe, options.params?.[recipe.id]);
    if (!params.ok) {
      fail("invalid_params", params.message);
      continue;
    }

    const deps: Record<string, DependencyResult> = {};
    for (const dep of recipe.dependsOn) deps[dep] = known.get(dep) as DependencyResult;
    let payload: EvaluationPayload = { repo: options.repo, params: params.value, deps, now };
    if (loopback) payload = roundTrip(payload);
    payloads.set(recipe.id, payload);

    const transport = transportFor(recipe);
    const ctx = createCheckContext(payload, transport, logs, recipe.dependsOn);
    options.onStart?.(recipe.id);

    try {
      // 4. Intrinsic applicability.
      if (recipe.appliesTo !== undefined) {
        const applies = await withTimeout(
          Promise.resolve(typeof recipe.appliesTo === "function" ? recipe.appliesTo(ctx) : specApplies(recipe.appliesTo, ctx)),
          timeoutMs,
        );
        if (!applies) {
          finish("not_applicable");
          continue;
        }
      }

      // 5. The check itself.
      let result = await withTimeout(
        Promise.resolve().then(() => recipe.check(ctx)),
        timeoutMs,
      );
      if (loopback) result = roundTrip(result);
      const problem = describeInvalidResult(result);
      if (problem) {
        fail("invalid_result", `Recipe "${recipe.id}": ${problem}`);
        continue;
      }
      results.set(recipe.id, result);
      const extra: Partial<RecipeOutcome> = {};
      if (result.message !== undefined) extra.message = result.message;
      if (result.data !== undefined) extra.data = result.data;
      if (result.status === "fail") {
        const capped = capEvidence(result.evidence ?? []);
        extra.evidence = capped.evidence;
        if (capped.truncated) extra.evidenceTruncated = true;
      }
      finish(result.status, extra);
    } catch (error) {
      if (error instanceof TimeoutError) fail("timeout", `Recipe "${recipe.id}" ${error.message}`);
      else fail("exception", errorMessage(error));
    }
  }

  return { report: { repo: options.repo, outcomes, skipped }, payloads, results };
}
