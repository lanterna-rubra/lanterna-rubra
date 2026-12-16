import { defineRecipe, fail, type ParamsSchema, pass, type Recipe } from "@lanterna-rubra/core/model";
import { isMap, isScalar, LineCounter, type Node, parseDocument } from "yaml";
import type { z } from "zod";

import { evaluateCheck } from "./check.ts";
import { applyFixSteps } from "./fix.ts";
import { interpolate } from "./interpolate.ts";
import { parseDocumentPath } from "./paths.ts";
import { type CheckNode, FIX_KEYS, type FixStep, type RecipeDocument, recipeDocument } from "./schema.ts";

export interface DeclarativeIssue {
  file: string;
  /** Location in the YAML document, e.g. `spec.check.anyOf[1].fileExists`. */
  path: string;
  line?: number;
  message: string;
}

/** Raised for an invalid recipe document. Carries every problem found, not only the first. */
export class DeclarativeError extends Error {
  override readonly name = "DeclarativeError";
  constructor(readonly issues: DeclarativeIssue[]) {
    super(issues.map(formatIssue).join("\n"));
  }
}

export function formatIssue(issue: DeclarativeIssue): string {
  const where = `${issue.file}${issue.line !== undefined ? `:${issue.line}` : ""}`;
  return `${where}${issue.path ? ` ${issue.path}` : ""}: ${issue.message}`;
}

type Path = Array<string | number>;

function formatPath(path: Path): string {
  return path.reduce<string>(
    (out, segment) => (typeof segment === "number" ? `${out}[${segment}]` : out === "" ? segment : `${out}.${segment}`),
    "",
  );
}

/** Parse and validate a recipe document. Throws `DeclarativeError` with file, path and line. */
export function parseRecipeDocument(text: string, file = "<inline>"): RecipeDocument {
  const lineCounter = new LineCounter();
  const yaml = parseDocument(text, { lineCounter });

  if (yaml.errors.length > 0) {
    throw new DeclarativeError(
      yaml.errors.map((error) => ({ file, path: "", line: error.linePos?.[0].line, message: error.message.split("\n")[0] as string })),
    );
  }

  const lineAt = (path: Path, key?: string): number | undefined => {
    // The deepest node that exists along the path; an absent field is reported at its parent.
    for (let length = path.length; length >= 0; length--) {
      const node = (length === 0 ? yaml.contents : yaml.getIn(path.slice(0, length), true)) as Node | null | undefined;
      if (!node?.range) continue;
      if (key !== undefined && length === path.length && isMap(node)) {
        const pair = node.items.find((item) => isScalar(item.key) && item.key.value === key);
        const keyRange = (pair?.key as Node | undefined)?.range;
        if (keyRange) return lineCounter.linePos(keyRange[0]).line;
      }
      return lineCounter.linePos(node.range[0]).line;
    }
    return undefined;
  };

  const issues: DeclarativeIssue[] = [];
  const add = (path: Path, message: string, key?: string) => {
    issues.push({ file, path: formatPath(key === undefined ? path : [...path, key]), line: lineAt(path, key), message });
  };

  const parsed = recipeDocument.safeParse(yaml.toJS());
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path as Path;
      if (issue.code === "unrecognized_keys") {
        for (const key of (issue as z.core.$ZodIssueUnrecognizedKeys).keys) add(path, "unknown field", key);
      } else {
        add(path, issue.message.replace(/^Invalid (input|option): /, ""));
      }
    }
    throw new DeclarativeError(issues);
  }

  // Problems a schema cannot express: regular expressions and document paths that do not parse,
  // and parameter defaults of the wrong type.
  const document = parsed.data;
  const tryIt = (path: Path, work: () => unknown) => {
    try {
      work();
    } catch (error) {
      add(path, (error as Error).message);
    }
  };
  const dynamic = (value: string) => value.includes("{{");
  const regex = (path: Path, pattern: string, flags?: string) => {
    if (!dynamic(pattern)) tryIt(path, () => new RegExp(pattern, flags));
  };
  const docPath = (path: Path, value: string) => {
    if (!dynamic(value)) tryIt(path, () => parseDocumentPath(value));
  };

  const walk = (node: CheckNode, at: Path) => {
    for (const key of ["fileMatches", "fileNotMatches"] as const) {
      const match = node[key];
      if (match) regex([...at, key, "pattern"], match.pattern, match.flags);
    }
    for (const key of ["jsonPath", "yamlPath", "tomlPath"] as const) {
      const assertion = node[key];
      if (!assertion) continue;
      docPath([...at, key, "path"], assertion.path);
      if (assertion.matches !== undefined) regex([...at, key, "matches"], assertion.matches);
    }
    if (node.setting) {
      docPath([...at, "setting", "path"], node.setting.path);
      if (node.setting.matches !== undefined) regex([...at, "setting", "matches"], node.setting.matches);
    }
    node.allOf?.forEach((child, index) => void walk(child, [...at, "allOf", index]));
    node.anyOf?.forEach((child, index) => void walk(child, [...at, "anyOf", index]));
    if (node.not) walk(node.not, [...at, "not"]);
  };
  walk(document.spec.check, ["spec", "check"]);

  const fix = document.spec.fix;
  if (fix) {
    const checkStep = (step: FixStep, at: Path) => {
      if (step.setJsonPath) docPath([...at, "setJsonPath", "path"], step.setJsonPath.path);
      if (step.setYamlPath) docPath([...at, "setYamlPath", "path"], step.setYamlPath.path);
      if (step.replaceRegex) regex([...at, "replaceRegex", "pattern"], step.replaceRegex.pattern, step.replaceRegex.flags ?? "gm");
    };
    if (fix.steps) fix.steps.forEach((step, index) => void checkStep(step, ["spec", "fix", "steps", index]));
    else checkStep(fix, ["spec", "fix"]);
  }

  for (const [name, param] of Object.entries(document.spec.params ?? {})) {
    if (typeof param.default !== param.type) {
      add(["spec", "params", name, "default"], `default is a ${typeof param.default}, but the parameter type is ${param.type}`);
    }
  }

  if (issues.length > 0) throw new DeclarativeError(issues);
  return document;
}

function paramsSchema(params: NonNullable<RecipeDocument["spec"]["params"]>): ParamsSchema {
  return {
    safeParse(value) {
      const issues: Array<{ path: PropertyKey[]; message: string }> = [];
      const input = value ?? {};
      if (typeof input !== "object" || Array.isArray(input)) {
        return { success: false, error: { issues: [{ path: [], message: "expected an object of parameters" }] } };
      }
      const given = input as Record<string, unknown>;
      const data: Record<string, unknown> = {};
      for (const [name, param] of Object.entries(params)) {
        const resolved = given[name] ?? param.default;
        if (typeof resolved !== param.type) {
          issues.push({ path: [name], message: `expected a ${param.type}, got ${JSON.stringify(resolved)}` });
        }
        data[name] = resolved;
      }
      for (const name of Object.keys(given)) {
        if (!(name in params)) issues.push({ path: [name], message: "unknown parameter" });
      }
      return issues.length > 0 ? { success: false, error: { issues } } : { success: true, data };
    },
  };
}

function fixSteps(fix: NonNullable<RecipeDocument["spec"]["fix"]>): FixStep[] {
  if (fix.steps) return fix.steps;
  const step: Record<string, unknown> = {};
  for (const key of FIX_KEYS) if (fix[key] !== undefined) step[key] = fix[key];
  return [step as FixStep];
}

function usesSettings(node: CheckNode): boolean {
  if (node.setting) return true;
  return [...(node.allOf ?? []), ...(node.anyOf ?? []), ...(node.not ? [node.not] : [])].some(usesSettings);
}

const FILE_CHECKS = ["fileExists", "fileAbsent", "fileMatches", "fileNotMatches", "jsonPath", "yamlPath", "tomlPath"] as const;

function usesContent(node: CheckNode): boolean {
  if (FILE_CHECKS.some((key) => node[key] !== undefined)) return true;
  return [...(node.allOf ?? []), ...(node.anyOf ?? []), ...(node.not ? [node.not] : [])].some(usesContent);
}

/**
 * The inputs of a declarative recipe. What the checks read is known, so it is derived rather
 * than left to the author: a `setting` check adds `settings`, and a recipe that reads no file
 * does not ask for `content` (its repositories need not be downloaded at all).
 */
function inferInputs(spec: RecipeDocument["spec"]): RecipeDocument["spec"]["inputs"] {
  const settings = usesSettings(spec.check);
  if (spec.inputs !== undefined) return settings && !spec.inputs.includes("settings") ? [...spec.inputs, "settings"] : spec.inputs;
  if (!settings) return undefined;
  const readsFiles = usesContent(spec.check) || spec.appliesTo?.fileExists !== undefined || spec.fix !== undefined;
  return readsFiles ? ["content", "settings"] : ["settings"];
}

/** Templates a declarative recipe's fix renders. Names built from parameters cannot be known statically and are left out. */
export function referencedTemplates(text: string, file = "<inline>"): string[] {
  const fix = parseRecipeDocument(text, file).spec.fix;
  if (!fix) return [];
  const names = fixSteps(fix)
    .map((step) => step.createFile?.template)
    .filter((name): name is string => name !== undefined && !name.includes("{{"));
  return [...new Set(names)].sort();
}

/** Compile a declarative recipe into the same `Recipe` a code recipe produces. */
export function compileRecipe(text: string, file = "<inline>"): Recipe {
  const { metadata, spec } = parseRecipeDocument(text, file);
  const description = metadata.description ?? metadata.title;
  const fix = spec.fix;

  try {
    return defineRecipe({
      ...metadata,
      description,
      dependsOn: spec.dependsOn,
      inputs: inferInputs(spec),
      providers: spec.providers,
      network: spec.network,
      ttl: spec.ttl,
      appliesTo: spec.appliesTo,
      params: spec.params ? paramsSchema(spec.params) : undefined,

      async check(ctx) {
        const scope = { params: ctx.params, repo: ctx.repo };
        const result = await evaluateCheck(spec.check, ctx, scope);
        if (result.ok) return pass();
        const message = spec.failureMessage === undefined ? result.message : interpolate(spec.failureMessage, scope);
        return fail({ message, evidence: result.evidence });
      },

      ...(fix
        ? {
            async fix(ctx, result) {
              await applyFixSteps(fixSteps(fix), ctx, { params: ctx.params, repo: ctx.repo });
              return {
                title: fix.title ?? `Fix: ${metadata.title}`,
                body: fix.body ?? `${description}\n\n${result.message}`,
              };
            },
          }
        : {}),
    } as Parameters<typeof defineRecipe>[0]);
  } catch (error) {
    if ((error as Error).name !== "RecipeDefinitionError") throw error;
    const field = (error as { field?: string }).field ?? "";
    throw new DeclarativeError([{ file, path: `metadata.${field}`, message: (error as Error).message }]);
  }
}
