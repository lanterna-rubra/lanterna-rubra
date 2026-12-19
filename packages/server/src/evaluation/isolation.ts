import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { SandboxHardening, SandboxProcess } from "@lanterna-rubra/core";

export type IsolationLevel = "process" | "sandbox";

/** Whether this is the compiled executable rather than Bun running the sources. */
export function isCompiled(): boolean {
  return /[/\\]\$bunfs[/\\]|~BUN[/\\]/.test(import.meta.path) || !/\.[cm]?[jt]s$/.test(import.meta.path);
}

function sourceRoot(): string {
  for (let directory = import.meta.dir; ; directory = dirname(directory)) {
    if (existsSync(join(directory, "bun.lock")) || existsSync(join(directory, "bun.lockb"))) return directory;
    if (dirname(directory) === directory) return dirname(import.meta.dir);
  }
}

export interface SandboxLauncher {
  level: IsolationLevel;
  /** The complete command line, for diagnostics. */
  command: string[];
  cwd: string;
  /** What a recipe process started this way did to itself, as the one started to prove the level said. */
  hardening?: SandboxHardening;
}

/**
 * How this executable starts itself in the `sandbox` role. Compiled, that is the executable and
 * one argument; from sources, Bun and the role's entry module — which is why reading the source
 * tree is allowed in that case, and only in that case.
 */
function selfCommand(): { exe: string; args: string[]; readable: string[]; cwd: string } {
  if (isCompiled()) return { exe: process.execPath, args: ["sandbox"], readable: [], cwd: "/" };
  const root = sourceRoot();
  return { exe: process.execPath, args: [join(import.meta.dir, "sandbox-role.ts")], readable: [root], cwd: root };
}

/** The macOS profile: nothing but reading the system's own libraries and this executable. */
function seatbeltProfile(exe: string, readable: string[]): string {
  const quoted = (path: string) => JSON.stringify(path);
  return `(version 1)
(allow default)
(deny network*)
(deny process-fork)
(deny process-exec)
(allow process-exec (literal ${quoted(exe)}))
(deny file-write*)
(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper"))
(deny file-read* (subpath "/"))
(allow file-read*
  (literal "/")
  (subpath "/System")
  (subpath "/usr/lib")
  (subpath "/usr/share")
  (subpath "/Library/Apple")
  (subpath "/private/var/db/dyld")
  (subpath "/private/var/db/timezone")
  (subpath "/dev")
  (literal ${quoted(exe)})
  ${readable.map((path) => `(subpath ${quoted(path)})`).join("\n  ")})
(allow file-read-metadata)
`;
}

/**
 * The Linux command: a new user, mount, PID, IPC, UTS and network namespace in which the only
 * files are the system's libraries and this executable, all read-only. No network device
 * exists, the environment is empty, and no other program is there to be started.
 */
function bubblewrapCommand(bwrap: string, exe: string, args: string[], readable: string[], cwd: string): string[] {
  const command = [bwrap, "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--cap-drop", "ALL"];
  for (const directory of ["/lib", "/lib64", "/usr/lib", "/usr/lib64", "/usr/share/zoneinfo", "/etc/ld.so.cache"])
    command.push("--ro-bind-try", directory, directory);
  command.push("--proc", "/proc", "--dev", "/dev", "--ro-bind", exe, exe);
  for (const directory of readable) command.push("--ro-bind", directory, directory);
  command.push("--chdir", cwd, "--", exe, ...args);
  return command;
}

export function sandboxLauncher(level: IsolationLevel): SandboxLauncher {
  const self = selfCommand();
  if (level === "process") return { level, command: [self.exe, ...self.args], cwd: self.cwd };
  if (process.platform === "darwin") {
    return {
      level,
      command: ["/usr/bin/sandbox-exec", "-p", seatbeltProfile(self.exe, self.readable), self.exe, ...self.args],
      cwd: self.cwd,
    };
  }
  if (process.platform === "linux") {
    const bwrap = Bun.which("bwrap");
    if (!bwrap) throw new IsolationUnavailableError('the "bwrap" program (bubblewrap) is not installed');
    return { level, command: bubblewrapCommand(bwrap, self.exe, self.args, self.readable, self.cwd), cwd: "/" };
  }
  throw new IsolationUnavailableError(`there is no sandbox mechanism for ${process.platform}`);
}

export class IsolationUnavailableError extends Error {
  override readonly name = "IsolationUnavailableError";
  constructor(reason: string) {
    super(
      `Isolation level "sandbox" is not available here: ${reason}. Fix that, or set LR_ISOLATION=process — which is not a security boundary.`,
    );
  }
}

const MAX_LINE_BYTES = 16 * 1024 * 1024;

async function* lines(stream: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffered = "";
  let discarding = false;
  for await (const chunk of stream) {
    buffered += decoder.decode(chunk, { stream: true });
    for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (discarding) discarding = false;
      else yield line;
    }
    // A recipe that prints without end must not fill the worker's memory.
    if (buffered.length > MAX_LINE_BYTES) {
      buffered = "";
      discarding = true;
    }
  }
  if (buffered !== "" && !discarding) yield buffered;
}

/** Every process: its parent and its resident memory in bytes. */
type ProcessTable = Map<number, { parent: number; rss: number }>;

/**
 * The process table on Linux, read from `/proc` — where the kernel keeps it — and not from a
 * program: the image has no `ps`, and a limit that depends on one is no limit there.
 */
async function procTable(): Promise<ProcessTable> {
  const table: ProcessTable = new Map();
  const entries = await readdir("/proc");
  await Promise.all(
    entries.map(async (entry) => {
      const id = Number(entry);
      if (!Number.isInteger(id)) return;
      let status: string;
      try {
        status = await Bun.file(`/proc/${entry}/status`).text();
      } catch {
        return; // It ended while the directory was being read.
      }
      let parent: number | undefined;
      let kilobytes = 0; // A kernel thread has no line for it, and no memory of its own.
      for (const line of status.split("\n")) {
        if (line.startsWith("PPid:")) parent = Number(line.slice(5).trim());
        else if (line.startsWith("VmRSS:")) kilobytes = Number.parseInt(line.slice(6).trim(), 10);
      }
      if (parent === undefined || Number.isNaN(parent) || Number.isNaN(kilobytes)) return;
      table.set(id, { parent, rss: kilobytes * 1024 });
    }),
  );
  return table;
}

/** The process table elsewhere, as `ps` prints it. */
async function psTable(): Promise<ProcessTable> {
  const table: ProcessTable = new Map();
  const ps = Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,rss="], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const text = await new Response(ps.stdout).text();
  for (const row of text.split("\n")) {
    const [id, parent, kilobytes] = row.trim().split(/\s+/).map(Number);
    if (id === undefined || parent === undefined || kilobytes === undefined || Number.isNaN(kilobytes)) continue;
    table.set(id, { parent, rss: kilobytes * 1024 });
  }
  return table;
}

/**
 * Resident memory of a process and everything it started, in bytes; undefined when it cannot
 * be measured here, or the process is gone.
 */
export async function treeMemory(pid: number): Promise<number | undefined> {
  if (process.platform === "win32") return undefined;
  try {
    const table = await (process.platform === "linux" ? procTable() : psTable());
    if (!table.has(pid)) return undefined;
    const children = new Map<number, number[]>();
    const rss = new Map<number, number>();
    for (const [id, one] of table) {
      rss.set(id, one.rss);
      children.set(one.parent, [...(children.get(one.parent) ?? []), id]);
    }
    let total = 0;
    for (const stack = [pid]; stack.length > 0;) {
      const id = stack.pop() as number;
      total += rss.get(id) ?? 0;
      stack.push(...(children.get(id) ?? []));
    }
    return total;
  } catch {
    return undefined;
  }
}

/** Start one sandbox process. Its environment is empty whatever the level. */
export function spawnSandbox(launcher: SandboxLauncher): SandboxProcess {
  const child = Bun.spawn(launcher.command, { cwd: launcher.cwd, env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let noise = "";
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) noise = (noise + decoder.decode(chunk, { stream: true })).slice(-4096);
  })().catch(() => {});
  return {
    write(line) {
      try {
        child.stdin.write(`${line}\n`);
        void child.stdin.flush();
      } catch {
        // The process is gone; the driver notices through `lines` ending.
      }
    },
    lines: lines(child.stdout),
    kill() {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    },
    memoryBytes: () => treeMemory(child.pid),
    diagnostics: () => noise.trim(),
  };
}

/**
 * Prove that a sandbox process can be started at this level: start one and wait for it to
 * announce itself. A level that cannot be had is an error, never a quiet downgrade.
 */
export async function verifyIsolation(level: IsolationLevel, timeoutMs = 20_000): Promise<SandboxLauncher> {
  const launcher = sandboxLauncher(level);
  const child = spawnSandbox(launcher);
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    for await (const line of child.lines) {
      if (!line.startsWith("@lr ")) continue;
      let message: { t?: unknown; hardening?: SandboxHardening };
      try {
        message = JSON.parse(line.slice(4)) as typeof message;
      } catch {
        continue;
      }
      if (message.t !== "ready") continue;
      return message.hardening === undefined ? launcher : { ...launcher, hardening: message.hardening };
    }
  } finally {
    clearTimeout(timer);
    child.kill();
  }
  const detail = child.diagnostics?.() ?? "";
  if (level === "sandbox")
    throw new IsolationUnavailableError(
      `a sandbox process could not be started${detail ? ` (${detail.split("\n").slice(-3).join(" | ")})` : ""}`,
    );
  throw new Error(`A sandbox process could not be started: ${detail || "it exited without a word"}`);
}
