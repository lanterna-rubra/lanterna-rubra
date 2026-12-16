import { getAtPath } from "./paths.ts";

const EXPRESSION = /\{\{\s*([A-Za-z_][\w.]*)\s*\}\}/g;

function lookup(expression: string, scope: Record<string, unknown>): unknown {
  const value = getAtPath(scope, expression.split("."));
  if (value === undefined) throw new Error(`Unknown reference {{${expression}}}; available roots: ${Object.keys(scope).join(", ")}`);
  return value;
}

/**
 * Substitute `{{params.x}}` and `{{repo.name}}` references.
 * A string that is exactly one reference yields the referenced value with its type intact, so
 * `gte: "{{params.min}}"` compares against a number.
 */
export function interpolate<T>(value: T, scope: Record<string, unknown>): T {
  if (typeof value === "string") {
    const whole = /^\{\{\s*([A-Za-z_][\w.]*)\s*\}\}$/.exec(value);
    if (whole) return lookup(whole[1] as string, scope) as T;
    return value.replace(EXPRESSION, (_match, expression: string) => String(lookup(expression, scope))) as T;
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, scope)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolate(item, scope)])) as T;
  }
  return value;
}
