import { readFileSync } from "node:fs";

import { SECRET_FILE_SUFFIX, secretNameProblem } from "./model/secret-name.ts";

/**
 * Secrets for recipes: values a recipe needs to authenticate to a service of the organization's.
 *
 * A recipe declares the secrets it needs by name; the process that evaluates it — a worker, or
 * `lr` on a person's machine — reads the values from its own environment, under a prefix that
 * no setting of the product's own carries, and hands a recipe the values of what it declared
 * and nothing else.
 */
export const SECRET_ENV_PREFIX = "LR_SECRET_";
const FILE_SUFFIX = SECRET_FILE_SUFFIX;

/** Secret values by name. */
export type Secrets = Readonly<Record<string, string>>;

/** The environment variable a secret is read from. */
export function secretVariable(name: string): string {
  return `${SECRET_ENV_PREFIX}${name}`;
}

/**
 * The secrets an environment holds: `LR_SECRET_<NAME>` is the value of the secret `<NAME>`, and
 * `LR_SECRET_<NAME>_FILE` the path of a file that holds it. A variable that is empty is not set.
 * Nothing else of the environment is looked at.
 */
export function readSecrets(
  env: Readonly<Record<string, string | undefined>>,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): { secrets: Record<string, string>; problems: string[] } {
  const secrets: Record<string, string> = {};
  const problems: string[] = [];
  const variables = Object.keys(env)
    .filter((variable) => variable.startsWith(SECRET_ENV_PREFIX))
    .sort();
  // Values given directly first, so that one is not replaced by a file of the same name.
  for (const fromFile of [false, true]) {
    for (const variable of variables) {
      if (variable.endsWith(FILE_SUFFIX) !== fromFile) continue;
      const given = env[variable]?.trim();
      if (given === undefined || given === "") continue;
      const name = variable.slice(SECRET_ENV_PREFIX.length, fromFile ? -FILE_SUFFIX.length : undefined);
      const problem = secretNameProblem(name);
      if (problem !== undefined) {
        problems.push(`${variable}: the name of a secret ${problem}.`);
        continue;
      }
      if (name in secrets) continue;
      if (!fromFile) {
        secrets[name] = given;
        continue;
      }
      try {
        const value = readFile(given).trim();
        if (value === "") problems.push(`${variable}: ${given} is empty.`);
        else secrets[name] = value;
      } catch (error) {
        problems.push(`${variable}: ${given} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
      }
    }
  }
  return { secrets, problems };
}

const MASK = "[REDACTED]";

/** Replaces text. */
export type Mask = (text: string) => string;

/**
 * A mask for the given secret values: every occurrence of one — as it is, in base64, or encoded
 * for a URL — is replaced. This is what keeps a value a recipe was handed out of what is stored,
 * logged and written to a repository, whatever the value looks like.
 */
export function secretMask(values: Iterable<string>): Mask {
  const forms = new Set<string>();
  for (const value of values) {
    if (value === "") continue;
    const bytes = Buffer.from(value, "utf8");
    const base64 = bytes.toString("base64");
    // Base64 pads to a multiple of four with one `=` or two, by the number of bytes.
    const padding = (3 - (bytes.length % 3)) % 3;
    for (const form of [value, base64, base64.slice(0, base64.length - padding), bytes.toString("base64url"), encodeURIComponent(value)]) {
      forms.add(form);
    }
  }
  // Longest first: a value that contains another is replaced whole.
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  if (ordered.length === 0) return (text) => text;
  return (text) => {
    let out = text;
    for (const form of ordered) if (out.includes(form)) out = out.split(form).join(MASK);
    return out;
  };
}

/** Whether any of the secret values occurs in the text, in any of the forms `secretMask` knows. */
export function holdsSecret(text: string, mask: Mask): boolean {
  return mask(text) !== text;
}

/** Mask every string inside a JSON-like value — keys included — to a bounded depth. */
export function maskValue<T>(value: T, mask: Mask, depth = 0): T {
  if (typeof value === "string") return mask(value) as T;
  if (value === null || typeof value !== "object") return value;
  // Deeper than anything a result should hold: dropped, since it cannot be vouched for.
  if (depth > 32) return undefined as T;
  if (Array.isArray(value)) return value.map((item) => maskValue(item, mask, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[mask(key)] = maskValue(item, mask, depth + 1);
  return out as T;
}
