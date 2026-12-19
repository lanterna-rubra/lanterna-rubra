/**
 * What the Linux kernel lets a process do to itself, without a privilege and without a helper
 * program, to keep what it holds from the other processes of its user — and, for the recipe
 * process, to keep the files of that user from itself.
 *
 * Two measures, both irrevocable for the life of the process:
 *
 * - **Closing a process to others** (`PR_SET_DUMPABLE`). The kernel then gives the process's
 *   entries under `/proc` — its environment, its memory, its open files — to root, and refuses
 *   another process of the same user that tries to attach to it. Any kernel has it.
 * - **Giving up the file system** (Landlock, Linux 5.13). The process and whatever it starts can
 *   no longer open, create, remove or execute any file. What it has open stays open.
 *
 * Elsewhere than Linux nothing is done, and the answer says so.
 */
import { dlopen, FFIType, ptr, read } from "bun:ffi";

export interface Measure {
  /** Whether the measure is in force. */
  done: boolean;
  /** How it was done, or why it was not: for the log. */
  detail: string;
}

const PR_GET_DUMPABLE = 3;
const PR_SET_DUMPABLE = 4;
const PR_SET_NO_NEW_PRIVS = 38;
// The same numbers on every architecture Linux has gained since they were added.
const SYS_LANDLOCK_CREATE_RULESET = 444;
const SYS_LANDLOCK_RESTRICT_SELF = 446;
const LANDLOCK_CREATE_RULESET_VERSION = 1;
/** How many kinds of file access each version of Landlock knows; a ruleset must name no other. */
const FILE_ACCESS_KINDS: Record<number, number> = { 1: 13, 2: 14, 3: 15, 4: 15 };
const NEWEST_FILE_ACCESS_KINDS = 16;

const ERRORS: Record<number, string> = {
  1: "the container's system-call filter refuses it (EPERM)",
  38: "this kernel has no Landlock (ENOSYS)",
  95: "Landlock is built into this kernel and not switched on (EOPNOTSUPP)",
};

function openLibc() {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  let failure: unknown;
  for (const name of ["libc.so.6", `libc.musl-${arch}.so.1`]) {
    try {
      return dlopen(name, {
        prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
        syscall: { args: [FFIType.i64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i64 },
        __errno_location: { args: [], returns: FFIType.ptr },
      }).symbols;
    } catch (error) {
      failure = error;
    }
  }
  throw new Error(`the C library could not be opened (${(failure as Error).message})`);
}

let libc: ReturnType<typeof openLibc> | undefined;
const c = () => (libc ??= openLibc());

function lastError(): string {
  const location = c().__errno_location();
  const code = location === null ? 0 : read.i32(location, 0);
  return ERRORS[code] ?? `the kernel refused (error ${code})`;
}

const NOT_LINUX: Measure = { done: false, detail: `nothing is done on ${process.platform}` };

/**
 * Close this process to the other processes of its user: none of them can read its environment
 * or its memory after this, or attach to it. It keeps what a server holds — the database
 * address, a provider key, the secrets for recipes — from recipe code, which runs as the same
 * user at the `process` level.
 */
export function closeToOthers(): Measure {
  if (process.platform !== "linux") return NOT_LINUX;
  try {
    if (c().prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0) return { done: false, detail: lastError() };
    if (c().prctl(PR_GET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0) return { done: false, detail: "the kernel did not keep the setting" };
    return { done: true, detail: "not dumpable" };
  } catch (error) {
    return { done: false, detail: (error as Error).message };
  }
}

/** The version of Landlock this kernel offers; 0 when it offers none. Changes nothing. */
export function landlockVersion(): number {
  if (process.platform !== "linux") return 0;
  try {
    const version = Number(c().syscall(BigInt(SYS_LANDLOCK_CREATE_RULESET), 0n, 0n, BigInt(LANDLOCK_CREATE_RULESET_VERSION)));
    return version > 0 ? version : 0;
  } catch {
    return 0;
  }
}

/**
 * Give up the file system, for this process and everything it starts: no file can be opened,
 * created, removed or executed from here on. The recipe process does this before it is handed
 * any recipe code — it needs no file: its code is loaded, and what a recipe reads comes over
 * the pipe from the worker.
 */
export function giveUpFiles(): Measure {
  if (process.platform !== "linux") return NOT_LINUX;
  try {
    const version = Number(c().syscall(BigInt(SYS_LANDLOCK_CREATE_RULESET), 0n, 0n, BigInt(LANDLOCK_CREATE_RULESET_VERSION)));
    if (version <= 0) return { done: false, detail: lastError() };
    // Every kind of file access this kernel can deny, and no rule that allows any of them.
    const kinds = FILE_ACCESS_KINDS[version] ?? NEWEST_FILE_ACCESS_KINDS;
    const ruleset = new BigUint64Array([(1n << BigInt(kinds)) - 1n]);
    const descriptor = Number(c().syscall(BigInt(SYS_LANDLOCK_CREATE_RULESET), BigInt(ptr(ruleset)), 8n, 0n));
    if (descriptor < 0) return { done: false, detail: lastError() };
    // A process may restrict itself only once it has given up gaining privileges.
    if (c().prctl(PR_SET_NO_NEW_PRIVS, 1n, 0n, 0n, 0n) !== 0) return { done: false, detail: lastError() };
    if (Number(c().syscall(BigInt(SYS_LANDLOCK_RESTRICT_SELF), BigInt(descriptor), 0n, 0n)) !== 0)
      return { done: false, detail: lastError() };
    return { done: true, detail: `landlock ${version}` };
  } catch (error) {
    return { done: false, detail: (error as Error).message };
  }
}
