import type { CheckContext, Evidence } from "@lanterna-rubra/core/model";
import { parse as parseJsonc, type ParseError, printParseErrorCode } from "jsonc-parser";
import { parse as parseYaml } from "yaml";

import { interpolate } from "./interpolate.ts";
import { deepEqual, getAtPath, parseDocumentPath } from "./paths.ts";
import type { CheckNode } from "./schema.ts";

export interface NodeResult {
  ok: boolean;
  /** Why the check does not hold. Empty when it does. */
  message: string;
  evidence: Evidence[];
}

type Scope = Record<string, unknown>;
type Format = "json" | "yaml" | "toml";

const OK: NodeResult = { ok: true, message: "", evidence: [] };
const failed = (message: string, evidence: Evidence[] = []): NodeResult => ({ ok: false, message, evidence });
const show = (value: unknown): string => (value === undefined ? "undefined" : JSON.stringify(value));

/** File content, or null when the path is not a file. Other failures propagate. */
export async function readIfExists(ctx: CheckContext<unknown>, path: string): Promise<string | null> {
  try {
    return await ctx.files.read(path);
  } catch (error) {
    if ((error as Error)?.name === "FileNotFoundError") return null;
    throw error;
  }
}

export function parseStructured(format: Format, text: string): unknown {
  if (format === "json") {
    const errors: ParseError[] = [];
    const value = parseJsonc(text, errors, { allowTrailingComma: true });
    if (errors.length > 0) {
      const first = errors[0] as ParseError;
      throw new Error(`${printParseErrorCode(first.error)} at offset ${first.offset}`);
    }
    return value;
  }
  if (format === "yaml") return parseYaml(text);
  return Bun.TOML.parse(text);
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

type Assertion = Omit<NonNullable<CheckNode["jsonPath"]>, "file">;

/** What is wrong with the value, or null when every operator holds. */
function assertValue(assertion: Assertion, value: unknown): string | null {
  const present = value !== undefined;
  if (assertion.exists !== undefined && present !== assertion.exists) {
    return assertion.exists ? "is missing" : `is present (${show(value)}) but must not be`;
  }
  const operators = ["equals", "matches", "oneOf", "gt", "gte", "lt", "lte"] as const;
  if (!operators.some((operator) => assertion[operator] !== undefined)) return null;
  if (!present) return "is missing";

  if (assertion.equals !== undefined && !deepEqual(value, assertion.equals)) {
    return `is ${show(value)}, expected ${show(assertion.equals)}`;
  }
  if (assertion.matches !== undefined) {
    if (typeof value !== "string") return `is ${show(value)}, which is not a string`;
    if (!new RegExp(assertion.matches).test(value)) return `is ${show(value)}, which does not match /${assertion.matches}/`;
  }
  if (assertion.oneOf !== undefined && !assertion.oneOf.some((candidate) => deepEqual(value, candidate))) {
    return `is ${show(value)}, expected one of ${show(assertion.oneOf)}`;
  }
  const comparisons = [
    ["gt", (a: number, b: number) => a > b, "greater than"],
    ["gte", (a: number, b: number) => a >= b, "at least"],
    ["lt", (a: number, b: number) => a < b, "less than"],
    ["lte", (a: number, b: number) => a <= b, "at most"],
  ] as const;
  for (const [operator, holds, words] of comparisons) {
    const bound = assertion[operator];
    if (bound === undefined) continue;
    if (typeof bound !== "number") throw new Error(`${operator} must resolve to a number, got ${show(bound)}`);
    if (typeof value !== "number") return `is ${show(value)}, which is not a number`;
    if (!holds(value, bound)) return `is ${value}, expected ${words} ${bound}`;
  }
  return null;
}

async function evaluatePath(
  format: Format,
  raw: NonNullable<CheckNode["jsonPath"]>,
  ctx: CheckContext<unknown>,
  scope: Scope,
): Promise<NodeResult> {
  const assertion = interpolate(raw, scope);
  const text = await readIfExists(ctx, assertion.file);
  if (text === null) return failed(`File not found: ${assertion.file}`, [{ path: assertion.file, detail: "file not found" }]);
  let document: unknown;
  try {
    document = parseStructured(format, text);
  } catch (error) {
    const detail = `not valid ${format.toUpperCase()}: ${(error as Error).message.split("\n")[0]}`;
    return failed(`${assertion.file} is ${detail}`, [{ path: assertion.file, detail }]);
  }
  const problem = assertValue(assertion, getAtPath(document, parseDocumentPath(assertion.path)));
  if (problem === null) return OK;
  return failed(`${assertion.file}: ${assertion.path} ${problem}`, [{ path: assertion.file, detail: `${assertion.path} ${problem}` }]);
}

async function evaluateSetting(raw: NonNullable<CheckNode["setting"]>, ctx: CheckContext<unknown>, scope: Scope): Promise<NodeResult> {
  const assertion = interpolate(raw, scope);
  const problem = assertValue(assertion, getAtPath(await ctx.settings.get(), parseDocumentPath(assertion.path)));
  if (problem === null) return OK;
  return failed(`Setting ${assertion.path} ${problem}`, [{ detail: `${assertion.path} ${problem}` }]);
}

type FileMatch = NonNullable<CheckNode["fileMatches"]>;

async function evaluateMatch(raw: FileMatch, mustMatch: boolean, ctx: CheckContext<unknown>, scope: Scope): Promise<NodeResult> {
  const { path, pattern, flags } = interpolate(raw, scope);
  const text = await readIfExists(ctx, path);
  if (text === null) {
    // A file that is not there cannot contain anything objectionable.
    return mustMatch ? failed(`File not found: ${path}`, [{ path, detail: "file not found" }]) : OK;
  }
  const match = new RegExp(pattern, flags ?? "m").exec(text);
  if (mustMatch) {
    return match ? OK : failed(`${path} does not match /${pattern}/`, [{ path, detail: `no match for /${pattern}/` }]);
  }
  if (!match) return OK;
  return failed(`${path} must not match /${pattern}/`, [{ path, line: lineOf(text, match.index), detail: `matches /${pattern}/` }]);
}

/** A short description of what a check requires, for messages about combinators. */
export function describeCheck(node: CheckNode): string {
  const describeAssertion = (a: Assertion & { file?: string }) => {
    const parts: string[] = [];
    if (a.exists !== undefined) parts.push(a.exists ? "exists" : "is absent");
    if (a.equals !== undefined) parts.push(`equals ${show(a.equals)}`);
    if (a.matches !== undefined) parts.push(`matches /${a.matches}/`);
    if (a.oneOf !== undefined) parts.push(`is one of ${show(a.oneOf)}`);
    for (const [operator, sign] of [
      ["gt", ">"],
      ["gte", ">="],
      ["lt", "<"],
      ["lte", "<="],
    ] as const) {
      if (a[operator] !== undefined) parts.push(`${sign} ${a[operator]}`);
    }
    return `${a.file === undefined ? "setting" : `${a.file}:`} ${a.path} ${parts.join(" and ")}`;
  };
  if (node.fileExists !== undefined) return `${node.fileExists} exists`;
  if (node.fileAbsent !== undefined) return `${node.fileAbsent} is absent`;
  if (node.fileMatches) return `${node.fileMatches.path} matches /${node.fileMatches.pattern}/`;
  if (node.fileNotMatches) return `${node.fileNotMatches.path} does not match /${node.fileNotMatches.pattern}/`;
  if (node.jsonPath) return describeAssertion(node.jsonPath);
  if (node.yamlPath) return describeAssertion(node.yamlPath);
  if (node.tomlPath) return describeAssertion(node.tomlPath);
  if (node.setting) return describeAssertion(node.setting);
  if (node.allOf) return `all of (${node.allOf.map(describeCheck).join("; ")})`;
  if (node.anyOf) return `any of (${node.anyOf.map(describeCheck).join(" | ")})`;
  if (node.not) return `not (${describeCheck(node.not)})`;
  return "(empty check)";
}

async function evaluateBare(node: CheckNode, ctx: CheckContext<unknown>, scope: Scope): Promise<NodeResult> {
  if (node.fileExists !== undefined) {
    const pattern = interpolate(node.fileExists, scope);
    return (await ctx.files.exists(pattern)) ? OK : failed(`Missing: ${pattern}`, [{ path: pattern, detail: "not found" }]);
  }
  if (node.fileAbsent !== undefined) {
    const pattern = interpolate(node.fileAbsent, scope);
    const found = await ctx.files.glob(pattern);
    const hits = found.length > 0 ? found : (await ctx.files.exists(pattern)) ? [pattern] : [];
    if (hits.length === 0) return OK;
    return failed(
      `Must not exist: ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? ` and ${hits.length - 5} more` : ""}`,
      hits.map((path) => ({ path, detail: "must not exist" })),
    );
  }
  if (node.fileMatches) return evaluateMatch(node.fileMatches, true, ctx, scope);
  if (node.fileNotMatches) return evaluateMatch(node.fileNotMatches, false, ctx, scope);
  if (node.jsonPath) return evaluatePath("json", node.jsonPath, ctx, scope);
  if (node.yamlPath) return evaluatePath("yaml", node.yamlPath, ctx, scope);
  if (node.tomlPath) return evaluatePath("toml", node.tomlPath, ctx, scope);
  if (node.setting) return evaluateSetting(node.setting, ctx, scope);

  if (node.allOf) {
    const results: NodeResult[] = [];
    for (const child of node.allOf) results.push(await evaluateCheck(child, ctx, scope));
    const failures = results.filter((result) => !result.ok);
    if (failures.length === 0) return OK;
    return failed(
      failures.map((failure) => failure.message).join("; "),
      failures.flatMap((failure) => failure.evidence),
    );
  }
  if (node.anyOf) {
    const failures: NodeResult[] = [];
    for (const child of node.anyOf) {
      const result = await evaluateCheck(child, ctx, scope);
      if (result.ok) return OK;
      failures.push(result);
    }
    return failed(
      `None of the ${failures.length} alternatives hold: ${failures.map((failure, index) => `(${index + 1}) ${failure.message}`).join(" ")}`,
      failures.flatMap((failure) => failure.evidence),
    );
  }
  if (node.not) {
    const inner = await evaluateCheck(node.not, ctx, scope);
    return inner.ok ? failed(`Must not hold: ${describeCheck(interpolate(node.not, scope))}`) : OK;
  }
  throw new Error("Empty check node");
}

export async function evaluateCheck(node: CheckNode, ctx: CheckContext<unknown>, scope: Scope): Promise<NodeResult> {
  const result = await evaluateBare(node, ctx, scope);
  if (!result.ok && node.message !== undefined) return { ...result, message: interpolate(node.message, scope) };
  return result;
}
