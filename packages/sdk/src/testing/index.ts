/**
 * Test helpers for recipe authors. Runs on `bun test`.
 *
 *   import { testRecipe } from "@lanterna-rubra/sdk/testing";
 *   import recipe from "./recipe.ts";
 *
 *   testRecipe(recipe, {
 *     "passes when present": { fixture: "fixtures/ok", expect: "pass" },
 *     "fails when missing":  { fixture: "fixtures/empty", expect: "fail", fix: true },
 *   });
 *
 * Recipes are evaluated by the same engine that runs in production, and `fix: true` performs the
 * same verification. Fixtures are never modified.
 */
import { describe, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import {
  chainTemplates,
  type ContentSource,
  type DependencyResult,
  DirectoryContent,
  directoryTemplates,
  type EvaluateOptions,
  evaluateRepository,
  type Evidence,
  type FixResult,
  generateFix,
  isRecipe,
  mapTemplates,
  MemoryContent,
  type NormalizedSettings,
  type OrgDirectory,
  type Recipe,
  type RecipeOutcome,
  type RepoInfo,
  type RepositoryReport,
  type Status,
  type TemplateSource,
} from "@lanterna-rubra/core";
import { compileRecipe } from "@lanterna-rubra/declarative";

/** What a stand-in for the network answers a recipe's request with. */
export interface HttpReply {
  /** Default: 200. */
  status?: number;
  headers?: Record<string, string>;
  /** The body, as text. */
  body?: string;
  /** The body, as a value sent as JSON. Use instead of `body`. */
  json?: unknown;
}

export interface RecipeTestCase {
  /** A directory holding a repository state, relative to the test file. */
  fixture?: string;
  /** Inline repository content. Use instead of, not together with, `fixture`. */
  files?: Record<string, string>;
  /** The status the recipe must report. */
  expect: Status;
  /** Expected failure message: exact string or pattern. */
  message?: string | RegExp;
  /** Evidence items that must be present (matched partially). */
  evidence?: Array<Partial<Evidence>>;
  /** Expected `data` handed to dependents. */
  data?: unknown;
  /**
   * `true`: the recipe must produce a fix, and with that fix applied the check must pass.
   * An object additionally asserts on the resulting files: content (string or pattern), or
   * `null` for a file the fix deletes.
   */
  fix?: true | { files: Record<string, string | RegExp | null> };
  params?: Record<string, unknown>;
  /** Repository settings, for recipes with the `settings` input. */
  settings?: NormalizedSettings;
  /** Organization directory, for recipes with the `org` input. */
  org?: OrgDirectory;
  /** Values for the secrets the recipe declares, by name. They never come from the environment of the test. */
  secrets?: Record<string, string>;
  /**
   * What `ctx.http` reaches, in place of the network: called with the request a recipe makes
   * to a host it declares. Without it a recipe that needs the network is not evaluated.
   */
  http?: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => HttpReply | Promise<HttpReply>;
  /** Results of dependencies, instead of running them. */
  deps?: Record<string, { status: Status; data?: unknown }>;
  repo?: Partial<RepoInfo>;
  /** The evaluation time, for recipes with the `clock` input. */
  now?: Date | string;
}

export interface RecipeTestOptions {
  /** What fixture and recipe paths are relative to. Default: the directory of the calling file. */
  baseDir?: string;
  /** Real recipes this one depends on. They are evaluated first, against the same content. */
  with?: Array<Recipe | string>;
  /** Templates for fixes: a directory, or a map of name to text. Default: the control repo's `templates/`. */
  templates?: string | Record<string, string>;
}

export interface RecipeRun {
  recipe: Recipe;
  report: RepositoryReport;
  outcome: RecipeOutcome;
  /** Produce (and verify) the fix for this case. */
  fix(): Promise<FixResult>;
}

const THIS_FILE = import.meta.path;

/** Directory of the file that called into this module, found from the stack. */
function callerDir(): string {
  for (const line of (new Error().stack ?? "").split("\n").slice(1)) {
    const match = /((?:[A-Za-z]:)?[\\/][^():]+?):\d+:\d+\)?\s*$/.exec(line.replace("file://", ""));
    const file = match?.[1];
    if (file && file !== THIS_FILE && !file.includes("node:")) return dirname(file);
  }
  return process.cwd();
}

function loadRecipe(target: Recipe | string, baseDir: string): Recipe {
  if (typeof target !== "string") {
    if (!isRecipe(target)) throw new Error("testRecipe needs a recipe (the result of defineRecipe) or a path to a YAML recipe");
    return target;
  }
  const file = isAbsolute(target) ? target : resolve(baseDir, target);
  if (!/\.ya?ml$/.test(file)) throw new Error(`Only YAML recipes are loaded by path; import code recipes instead (${target})`);
  // Synchronous on purpose: tests are registered while the test file is being evaluated.
  return compileRecipe(readFileSync(file, "utf8"), target);
}

function controlRepoTemplates(start: string): TemplateSource | undefined {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "lanterna-rubra.yml")) || existsSync(join(dir, "templates"))) {
      const templates = join(dir, "templates");
      if (existsSync(templates) && statSync(templates).isDirectory()) return directoryTemplates(templates);
    }
    if (dirname(dir) === dir) return undefined;
  }
}

function contentOf(testCase: Pick<RecipeTestCase, "fixture" | "files">, baseDir: string): ContentSource {
  if (testCase.fixture !== undefined && testCase.files !== undefined) {
    throw new Error("A test case takes either `fixture` or `files`, not both");
  }
  if (testCase.files !== undefined) return new MemoryContent(testCase.files);
  if (testCase.fixture === undefined) return new MemoryContent({});
  const dir = isAbsolute(testCase.fixture) ? testCase.fixture : resolve(baseDir, testCase.fixture);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`Fixture directory not found: ${dir}`);
  // Walk the directory as it is: fixtures live inside another repository, whose ignore rules
  // must not hide parts of them.
  return new DirectoryContent(dir, { enumerate: "walk" });
}

/**
 * Evaluate a recipe for one test case and return what happened. `testRecipe` is built on this;
 * use it directly for assertions `testRecipe` does not offer.
 */
export async function runRecipe(
  target: Recipe | string,
  testCase: Omit<RecipeTestCase, "expect">,
  options: RecipeTestOptions = {},
): Promise<RecipeRun> {
  const baseDir = options.baseDir ?? callerDir();
  const recipe = loadRecipe(target, baseDir);
  const companions = (options.with ?? []).map((other) => loadRecipe(other, baseDir));
  const recipes = [recipe, ...companions.filter((other) => other.id !== recipe.id)];

  const fakeDeps: Record<string, DependencyResult> = {};
  for (const [id, dep] of Object.entries(testCase.deps ?? {})) fakeDeps[id] = { status: dep.status, data: dep.data };
  const known = new Set([...recipes.map((r) => r.id), ...Object.keys(fakeDeps)]);
  for (const candidate of recipes) {
    const missing = candidate.dependsOn.filter((dep) => !known.has(dep));
    if (missing.length > 0) {
      throw new Error(
        `Recipe "${candidate.id}" depends on ${missing.map((dep) => `"${dep}"`).join(", ")}. ` +
          "Supply the real recipe through the `with` option, or a result through `deps` in the test case.",
      );
    }
  }

  const templates =
    typeof options.templates === "string"
      ? directoryTemplates(isAbsolute(options.templates) ? options.templates : resolve(baseDir, options.templates))
      : chainTemplates(options.templates ? mapTemplates(options.templates) : undefined, controlRepoTemplates(baseDir));

  const http = testCase.http;
  const evaluation: EvaluateOptions = {
    recipes,
    content: contentOf(testCase, baseDir),
    repo: { name: "fixture", fullName: "fixture", provider: "local", topics: [], languages: [], attributes: {}, ...testCase.repo },
    select: [recipe.id],
    params: testCase.params ? { [recipe.id]: testCase.params } : undefined,
    settings: testCase.settings,
    org: testCase.org,
    fakeDeps,
    templates,
    now: testCase.now === undefined ? new Date("2026-01-01T00:00:00Z") : new Date(testCase.now),
    secrets: testCase.secrets ?? {},
    ...(http === undefined
      ? {}
      : {
          allowNetwork: true,
          // The host has already refused what the recipe does not declare: this stands for the network alone.
          fetch: (async (input: unknown, init?: { method?: string; headers?: unknown; body?: unknown }) => {
            const reply = await http(String(input), {
              method: init?.method ?? "GET",
              headers: { ...((init?.headers as Record<string, string> | undefined) ?? {}) },
              ...(typeof init?.body === "string" ? { body: init.body } : {}),
            });
            return new Response(reply.json !== undefined ? JSON.stringify(reply.json) : (reply.body ?? ""), {
              status: reply.status ?? 200,
              headers: { ...(reply.json !== undefined ? { "content-type": "application/json" } : {}), ...reply.headers },
            });
          }) as unknown as typeof fetch,
        }),
    // Always through the serializing boundary: a recipe that only works with shared memory
    // would break in production.
    transport: "loopback",
  };

  const report = await evaluateRepository(evaluation);
  const skipped = report.skipped.find((entry) => entry.recipeId === recipe.id);
  if (skipped) {
    if (skipped.reason === "secret_unavailable") {
      const names = skipped.missingSecrets ?? [];
      throw new Error(
        `Recipe "${recipe.id}" was not evaluated: it declares the secret${names.length === 1 ? "" : "s"} ${names.join(", ")}. Give ${names.length === 1 ? "it a value" : "each a value"} in \`secrets\` in the test case.`,
      );
    }
    const what = skipped.missingInputs?.join(", ") ?? `dependency ${skipped.dependency}`;
    const supply = (input: string) => (input === "external" ? "`http`" : `\`${input}\``);
    throw new Error(
      `Recipe "${recipe.id}" was not evaluated: it needs ${what}. Supply ${skipped.missingInputs?.map(supply).join(" and ") ?? "it"} in the test case.`,
    );
  }
  const outcome = report.outcomes.find((entry) => entry.recipeId === recipe.id) as RecipeOutcome;
  return { recipe, report, outcome, fix: () => generateFix({ ...evaluation, recipeId: recipe.id }) };
}

function describeOutcome(outcome: RecipeOutcome): string {
  const detail = outcome.error?.message ?? outcome.message;
  return `${outcome.status}${detail ? ` — ${detail}` : ""}`;
}

function assertText(actual: string | undefined, expected: string | RegExp, what: string): void {
  const ok = typeof expected === "string" ? actual === expected : actual !== undefined && expected.test(actual);
  if (!ok) throw new Error(`${what}: expected ${String(expected)}, got ${JSON.stringify(actual)}`);
}

/** Run one case and throw a readable error if it does not behave as declared. */
export async function assertRecipeCase(
  target: Recipe | string,
  testCase: RecipeTestCase,
  options: RecipeTestOptions = {},
): Promise<RecipeRun> {
  const run = await runRecipe(target, testCase, { ...options, baseDir: options.baseDir ?? callerDir() });
  const { outcome } = run;

  if (outcome.status !== testCase.expect) {
    throw new Error(`Expected "${run.recipe.id}" to report ${testCase.expect}, but it reported ${describeOutcome(outcome)}`);
  }
  if (testCase.message !== undefined) assertText(outcome.message, testCase.message, "Failure message");
  for (const wanted of testCase.evidence ?? []) {
    const found = outcome.evidence.some((item) => Object.entries(wanted).every(([key, value]) => item[key as keyof Evidence] === value));
    if (!found) throw new Error(`Evidence ${JSON.stringify(wanted)} not found in ${JSON.stringify(outcome.evidence)}`);
  }
  if (testCase.data !== undefined && !Bun.deepEquals(outcome.data, testCase.data)) {
    throw new Error(`Data: expected ${JSON.stringify(testCase.data)}, got ${JSON.stringify(outcome.data)}`);
  }

  if (testCase.fix !== undefined) {
    const result = await run.fix();
    if (result.status !== "fixed") {
      const why =
        result.status === "rejected"
          ? result.reason
          : result.status === "no_fix"
            ? "the recipe has no fix"
            : `the recipe reported ${describeOutcome(outcome)}`;
      throw new Error(`Expected "${run.recipe.id}" to produce a verified fix, but: ${why}`);
    }
    if (testCase.fix !== true) {
      for (const [path, expected] of Object.entries(testCase.fix.files)) {
        if (!result.changes.has(path))
          throw new Error(`The fix does not touch ${path}; it changes ${[...result.changes.keys()].join(", ")}`);
        const actual = result.changes.get(path);
        if (expected === null) {
          if (actual !== null) throw new Error(`Expected the fix to delete ${path}`);
        } else {
          assertText(actual ?? undefined, expected, `Content of ${path} after the fix`);
        }
      }
    }
  }
  return run;
}

/**
 * Register one test per case with `bun test`.
 * `target` is a code recipe, or the path of a YAML recipe relative to the test file.
 */
export function testRecipe(target: Recipe | string, cases: Record<string, RecipeTestCase>, options: RecipeTestOptions = {}): void {
  const baseDir = options.baseDir ?? callerDir();
  const name = typeof target === "string" ? target : target.id;
  describe(name, () => {
    for (const [title, testCase] of Object.entries(cases)) {
      test(title, async () => {
        await assertRecipeCase(target, testCase, { ...options, baseDir });
      });
    }
  });
}

export type { FixResult, RecipeOutcome, RepositoryReport };
