export type DocumentPath = Array<string | number>;

/**
 * Parse a document path: dotted keys with optional indexes and quoted keys.
 *   scripts.test            → ["scripts", "test"]
 *   jobs.build.steps[0].uses → ["jobs", "build", "steps", 0, "uses"]
 *   paths["a.b"].get        → ["paths", "a.b", "get"]
 * A leading "$." is accepted and ignored.
 */
export function parseDocumentPath(input: string): DocumentPath {
  const source = input.startsWith("$.") ? input.slice(2) : input === "$" ? "" : input;
  const out: DocumentPath = [];
  let i = 0;
  const fail = (why: string): never => {
    throw new Error(`Invalid path ${JSON.stringify(input)}: ${why} at position ${i}`);
  };
  while (i < source.length) {
    const char = source[i];
    if (char === ".") {
      i++;
      if (i >= source.length) fail("trailing dot");
      continue;
    }
    if (char === "[") {
      i++;
      const quote = source[i];
      if (quote === '"' || quote === "'") {
        const end = source.indexOf(`${quote}]`, i + 1);
        if (end === -1) fail("unterminated quoted key");
        out.push(source.slice(i + 1, end));
        i = end + 2;
      } else {
        const end = source.indexOf("]", i);
        if (end === -1) fail("unterminated index");
        const index = source.slice(i, end);
        if (!/^\d+$/.test(index)) fail(`index must be a number, got ${JSON.stringify(index)}`);
        out.push(Number(index));
        i = end + 1;
      }
      continue;
    }
    let end = i;
    while (end < source.length && source[end] !== "." && source[end] !== "[") end++;
    out.push(source.slice(i, end));
    i = end;
  }
  if (out.length === 0) fail("empty path");
  return out;
}

export function getAtPath(document: unknown, path: DocumentPath): unknown {
  let current = document;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = Array.isArray(current)
      ? typeof key === "number"
        ? current[key]
        : undefined
      : (current as Record<string, unknown>)[String(key)];
  }
  return current;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((item, index) => deepEqual(item, other[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => key in right && deepEqual(left[key], right[key]));
}
