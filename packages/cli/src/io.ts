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

const CODES = { red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, gray: 90, bold: 1, dim: 2 } as const;

export function painter(enabled: boolean) {
  const paint = (code: number) => (text: string) => (enabled ? `\u001b[${code}m${text}\u001b[0m` : text);
  return Object.fromEntries(Object.entries(CODES).map(([name, code]) => [name, paint(code)])) as Record<
    keyof typeof CODES,
    (text: string) => string
  >;
}

/** A problem with how the command was invoked. Exit code 3. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

export const EXIT = { ok: 0, failures: 1, errors: 2, usage: 3 } as const;
/** Version of every `--format json` output. 2 added policies, exemptions and the score to `lr run`. */
export const SCHEMA_VERSION = 2;
