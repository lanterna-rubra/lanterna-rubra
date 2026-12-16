import type { FixContext } from "@lanterna-rubra/core/model";
import { applyEdits, modify } from "jsonc-parser";
import { Document, isMap, isScalar, LineCounter, type Node, parseDocument, Scalar } from "yaml";

import { parseStructured, readIfExists } from "./check.ts";
import { interpolate } from "./interpolate.ts";
import { deepEqual, getAtPath, parseDocumentPath } from "./paths.ts";
import type { FixStep } from "./schema.ts";

type Scope = Record<string, unknown>;

function detectIndent(text: string): { insertSpaces: boolean; tabSize: number } {
  const indent = /^([ \t]+)\S/m.exec(text)?.[1];
  if (!indent) return { insertSpaces: true, tabSize: 2 };
  if (indent.includes("\t")) return { insertSpaces: false, tabSize: 1 };
  return { insertSpaces: true, tabSize: indent.length };
}

/** Set a value in JSON text, leaving everything else — indentation, comments, order — as it was. */
export function setJsonPath(text: string | null, path: string, value: unknown): string {
  const source = text ?? "{}\n";
  const segments = parseDocumentPath(path);
  if (deepEqual(getAtPath(parseStructured("json", source), segments), value)) return source;
  const { insertSpaces, tabSize } = detectIndent(source);
  const edits = modify(source, segments, value, {
    formattingOptions: { insertSpaces, tabSize, eol: source.includes("\r\n") ? "\r\n" : "\n" },
  });
  return applyEdits(source, edits);
}

/**
 * Set a value in YAML text, preserving comments, key order and the style of untouched nodes.
 *
 * The two common cases are done as surgical text edits, so that nothing else in the file moves:
 * replacing one scalar with another, and adding a key to an existing block mapping. Anything else
 * (replacing a collection, creating intermediate mappings, flow collections) re-serializes the
 * document, which keeps comments and order but may normalize spacing.
 */
export function setYamlPath(text: string | null, path: string, value: unknown): string {
  const segments = parseDocumentPath(path);
  if (text === null) {
    const created = new Document({});
    created.setIn(segments, value);
    return created.toString({ lineWidth: 0, flowCollectionPadding: false });
  }

  const lineCounter = new LineCounter();
  const document = parseDocument(text, { lineCounter });
  if (document.errors.length > 0) throw new Error(`not valid YAML: ${document.errors[0]?.message.split("\n")[0]}`);
  const existing = document.getIn(segments, true) as Node | undefined;
  if (existing !== undefined && deepEqual(existing.toJSON(), value)) return text;

  const holds = (candidate: string): boolean => {
    const reparsed = parseDocument(candidate);
    const node = reparsed.getIn(segments, true) as Node | undefined;
    return reparsed.errors.length === 0 && node !== undefined && deepEqual(node.toJSON(), value);
  };
  const isScalarValue = value === null || typeof value !== "object";

  // 1. Scalar replaced by scalar: rewrite only its characters, keeping its quoting style.
  if (isScalar(existing) && existing.range && isScalarValue) {
    const replacement = new Scalar(value);
    if (typeof value === "string" && typeof existing.value === "string" && existing.type !== undefined) {
      replacement.type = existing.type;
    }
    const rendered = new Document(replacement).toString({ lineWidth: 0 }).trimEnd();
    if (!rendered.includes("\n")) {
      const candidate = text.slice(0, existing.range[0]) + rendered + text.slice(existing.range[1]);
      if (holds(candidate)) return candidate;
    }
  }

  // 2. New key in an existing block mapping: insert one entry after the mapping's last one.
  const key = segments[segments.length - 1];
  const parent = (segments.length === 1 ? document.contents : document.getIn(segments.slice(0, -1), true)) as Node | null;
  if (existing === undefined && typeof key === "string" && isMap(parent) && !parent.flow && parent.items.length > 0) {
    const first = parent.items[0]?.key as Node | undefined;
    const lastPair = parent.items[parent.items.length - 1];
    const last = ((lastPair?.value as Node | null) ?? (lastPair?.key as Node | undefined)) as Node | undefined;
    if (first?.range && last?.range) {
      const indent = " ".repeat(lineCounter.linePos(first.range[0]).col - 1);
      const entry = new Document({ [key]: value })
        .toString({ lineWidth: 0, flowCollectionPadding: false, indent: indentWidth(text), indentSeq: seqIndented(text) })
        .trimEnd()
        .split("\n")
        .map((line) => indent + line)
        .join("\n");
      // The entry goes on its own line, right after the line on which the last value ends.
      const anchor = Math.max(last.range[1] - 1, 0);
      const lineEnd = text.indexOf("\n", anchor);
      const candidate = lineEnd === -1 ? `${text}\n${entry}\n` : `${text.slice(0, lineEnd + 1)}${entry}\n${text.slice(lineEnd + 1)}`;
      if (holds(candidate)) return candidate;
    }
  }

  // 3. Everything else: re-serialize. Comments and order survive; spacing may be normalized.
  document.setIn(segments, value);
  return document.toString({ lineWidth: 0, flowCollectionPadding: false, indent: indentWidth(text), indentSeq: seqIndented(text) });
}

function indentWidth(text: string): number {
  const { insertSpaces, tabSize } = detectIndent(text);
  return insertSpaces && tabSize > 1 ? tabSize : 2;
}

/** False when the file writes "key:\n- item" with the dash at the key's own indentation. */
function seqIndented(text: string): boolean {
  return !/^([ \t]*)[^\s#-][^\n]*:[ \t]*\n\1- /m.test(text);
}

export function appendLine(text: string | null, line: string): string {
  const source = text ?? "";
  if (source.split(/\r?\n/).includes(line)) return source;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  return `${source}${source === "" || source.endsWith("\n") ? "" : eol}${line}${eol}`;
}

/**
 * Apply fix steps in order and record the net result as file changes.
 * Every step is idempotent: on content that already complies it changes nothing.
 */
export async function applyFixSteps(steps: readonly FixStep[], ctx: FixContext<unknown>, scope: Scope): Promise<void> {
  const pending = new Map<string, string | null>();
  const current = async (path: string): Promise<string | null> =>
    pending.has(path) ? (pending.get(path) ?? null) : readIfExists(ctx, path);

  for (const raw of steps) {
    if (raw.createFile) {
      const step = interpolate(raw.createFile, scope);
      if ((await current(step.path)) !== null) continue;
      const content = step.content ?? (await ctx.templates.render(step.template as string, { ...scope, ...(step.vars ?? {}) }));
      pending.set(step.path, content);
    } else if (raw.deleteFile) {
      const { path } = interpolate(raw.deleteFile, scope);
      if ((await current(path)) !== null) pending.set(path, null);
    } else if (raw.setJsonPath) {
      const step = interpolate(raw.setJsonPath, scope);
      pending.set(step.file, setJsonPath(await current(step.file), step.path, step.value));
    } else if (raw.setYamlPath) {
      const step = interpolate(raw.setYamlPath, scope);
      pending.set(step.file, setYamlPath(await current(step.file), step.path, step.value));
    } else if (raw.appendLine) {
      const step = interpolate(raw.appendLine, scope);
      pending.set(step.file, appendLine(await current(step.file), step.line));
    } else if (raw.replaceRegex) {
      const step = interpolate(raw.replaceRegex, scope);
      const text = await current(step.file);
      if (text === null) throw new Error(`replaceRegex: file not found: ${step.file}`);
      pending.set(step.file, text.replace(new RegExp(step.pattern, step.flags ?? "gm"), step.replacement));
    }
  }

  for (const [path, content] of pending) {
    const original = await readIfExists(ctx, path);
    if (content === original) continue;
    if (content === null) ctx.changes.delete(path);
    else ctx.changes.write(path, content);
  }
}
