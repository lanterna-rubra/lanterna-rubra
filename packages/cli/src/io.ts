import { styleText } from "node:util";

/** Where a command writes. Injected so that commands can be tested in-process. */
export interface Io {
  out(text: string): void;
  err(text: string): void;
  color: boolean;
  cwd: string;
  env: Record<string, string | undefined>;
  /** Route the output of child processes through `out` instead of the terminal. For tests. */
  captureChildren?: boolean;
}

export function processIo(): Io {
  return {
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
    color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
    cwd: process.cwd(),
    env: process.env,
  };
}

const STYLES = ["red", "green", "yellow", "blue", "magenta", "cyan", "gray", "bold", "dim"] as const;
type Style = (typeof STYLES)[number];

/** Colors for the terminal. Whether they are on is decided once, by the caller, and not per stream. */
export function painter(enabled: boolean) {
  const paint = (style: Style) => (text: string) => (enabled ? styleText(style, text, { validateStream: false }) : text);
  return Object.fromEntries(STYLES.map((style) => [style, paint(style)])) as Record<Style, (text: string) => string>;
}

/** A problem with how the command was invoked. Exit code 3. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

export const EXIT = { ok: 0, failures: 1, errors: 2, usage: 3 } as const;
/** Version of every `--format json` output. 2 added policies, exemptions and the score to `lr run`. */
export const SCHEMA_VERSION = 2;
