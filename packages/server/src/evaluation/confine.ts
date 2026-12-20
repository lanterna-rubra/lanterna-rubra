/**
 * What the Linux kernel lets a process do to itself, without a privilege and without a helper
 * program, to keep what it holds from the other processes of its user — and, for the recipe
 * process, to keep the files of that user from itself.
 *
 * Three measures, all irrevocable for the life of the process:
 *
 * - **Closing a process to others** (`PR_SET_DUMPABLE`). The kernel then gives the process's
 *   entries under `/proc` — its environment, its memory, its open files — to root, and refuses
 *   another process of the same user that tries to attach to it. Any kernel has it.
 * - **Giving up the file system** (Landlock, Linux 5.13). The process and whatever it starts can
 *   no longer open, create, remove or execute any file. What it has open stays open.
 * - **Giving up the network** (a seccomp filter, Linux 4.14). The process and whatever it starts
 *   can no longer create a socket. It is the mechanism container runtimes confine every
 *   container with, so a host that runs containers has it, and a process may put a filter on
 *   itself in a container whose own filter is the runtime's default.
 *
 * The kernel applies the last two to the thread that asks. The runtime keeps threads of its own
 * — for requests, for files — and one that exists already is not covered by a restriction made
 * afterwards. The filter is therefore put on every thread at once, which the kernel offers; for
 * Landlock, on kernels that do not, the order has to do: the file system is given up at the very
 * start of the process, before the runtime has started a thread that opens files.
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

const SECCOMP_SET_MODE_FILTER = 1;
const SECCOMP_GET_ACTION_AVAIL = 2;
/** Put the filter on every thread of the process, or on none. */
const SECCOMP_FILTER_FLAG_TSYNC = 1;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO = 0x00050000;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const EACCES = 13;
const ENOSYS = 38;
/** The same number on every architecture. */
const SYS_IO_URING_SETUP = 425;
/** What differs between the architectures the product is built for. */
const SYSTEM_CALLS: Partial<Record<string, { audit: number; seccomp: number; socket: number }>> = {
  arm64: { audit: 0xc00000b7, seccomp: 277, socket: 198 },
  x64: { audit: 0xc000003e, seccomp: 317, socket: 41 },
};
/** From here up a number is a call of the x32 interface, which x86-64 kernels may offer beside their own. */
const X32_CALLS = 0x40000000;

const LANDLOCK_ERRORS: Record<number, string> = {
  1: "the container's system-call filter refuses it (EPERM)",
  38: "this kernel has no Landlock (ENOSYS)",
  95: "Landlock is built into this kernel and not switched on (EOPNOTSUPP)",
};
const SECCOMP_ERRORS: Record<number, string> = {
  1: "the container's system-call filter refuses it (EPERM)",
  22: "this kernel has no system-call filters, or none that cover every thread (EINVAL)",
  38: "this kernel has no seccomp (ENOSYS)",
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

function lastError(known: Record<number, string> = LANDLOCK_ERRORS): string {
  const location = c().__errno_location();
  const code = location === null ? 0 : read.i32(location, 0);
  return known[code] ?? `the kernel refused (error ${code})`;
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

/** One instruction of a system-call filter, with the places it jumps to by name. */
interface Instruction {
  code: number;
  k: number;
  label?: string;
  /** Where to go when the comparison holds; the next instruction otherwise. */
  then?: string;
}

const LOAD = 0x20; // a 32-bit word of the call's description: its number at 0, its architecture at 4
const IF_EQUAL = 0x15;
const IF_AT_LEAST = 0x35;
const RETURN = 0x06;

/**
 * The filter: no socket of any family, and no io_uring, which can create one without the call
 * that does. Both fail as they would for a process that is not permitted — a recipe that tries
 * gets an error it can read, and is not killed. A call made through another architecture's
 * interface, where the numbers mean other calls, ends the process.
 */
function networkFilter(calls: { audit: number; socket: number }): Uint8Array<ArrayBuffer> {
  const program: Instruction[] = [
    { code: LOAD, k: 4 },
    { code: IF_EQUAL, k: calls.audit, then: "ours" },
    { code: RETURN, k: SECCOMP_RET_KILL_PROCESS },
    { code: LOAD, k: 0, label: "ours" },
    { code: IF_AT_LEAST, k: X32_CALLS, then: "foreign" },
    { code: IF_EQUAL, k: calls.socket, then: "refused" },
    { code: IF_EQUAL, k: SYS_IO_URING_SETUP, then: "absent" },
    { code: RETURN, k: SECCOMP_RET_ALLOW },
    { code: RETURN, k: SECCOMP_RET_ERRNO | EACCES, label: "refused" },
    { code: RETURN, k: SECCOMP_RET_ERRNO | ENOSYS, label: "absent" },
    { code: RETURN, k: SECCOMP_RET_KILL_PROCESS, label: "foreign" },
  ];
  const bytes = new Uint8Array(program.length * 8);
  const view = new DataView(bytes.buffer);
  program.forEach((instruction, index) => {
    // A jump says how many instructions to skip, and only forwards.
    const target = instruction.then === undefined ? index + 1 : program.findIndex((other) => other.label === instruction.then);
    if (target <= index) throw new Error(`the filter jumps to "${instruction.then}", which is not ahead`);
    view.setUint16(index * 8, instruction.code, true);
    view.setUint8(index * 8 + 2, target - index - 1);
    view.setUint8(index * 8 + 3, 0);
    view.setUint32(index * 8 + 4, instruction.k >>> 0, true);
  });
  return bytes;
}

/** Whether this kernel lets a process give up the network, in a way that covers every thread. Changes nothing. */
export function networkCanBeGivenUp(): boolean {
  const calls = SYSTEM_CALLS[process.arch];
  if (process.platform !== "linux" || calls === undefined) return false;
  try {
    // Asks whether the kernel knows the action that ends a whole process. One that does has
    // filters, the call that sets them, and the flag that covers every thread — all older.
    const action = new Uint32Array([SECCOMP_RET_KILL_PROCESS]);
    return Number(c().syscall(BigInt(calls.seccomp), BigInt(SECCOMP_GET_ACTION_AVAIL), 0n, BigInt(ptr(action)))) === 0;
  } catch {
    return false;
  }
}

/**
 * Give up the network, for this process and everything it starts: no socket can be created from
 * here on — no connection opened, nothing listened on, no name looked up. The recipe process
 * does this before it is handed any recipe code. It needs no socket: it talks to the worker over
 * the pipes it was started with, and a request a recipe makes with `ctx.http` is made by the
 * worker.
 */
export function giveUpNetwork(): Measure {
  if (process.platform !== "linux") return NOT_LINUX;
  const calls = SYSTEM_CALLS[process.arch];
  if (calls === undefined)
    return { done: false, detail: `nothing is done on ${process.arch}: the system calls of this architecture are not known here` };
  try {
    const filter = networkFilter(calls);
    // What the kernel is handed: the number of instructions, and where they are.
    const program = new Uint8Array(16);
    const view = new DataView(program.buffer);
    view.setUint16(0, filter.length / 8, true);
    view.setBigUint64(8, BigInt(ptr(filter)), true);
    // A process may filter its own calls only once it has given up gaining privileges.
    if (c().prctl(PR_SET_NO_NEW_PRIVS, 1n, 0n, 0n, 0n) !== 0) return { done: false, detail: lastError(SECCOMP_ERRORS) };
    const result = Number(
      c().syscall(BigInt(calls.seccomp), BigInt(SECCOMP_SET_MODE_FILTER), BigInt(SECCOMP_FILTER_FLAG_TSYNC), BigInt(ptr(program))),
    );
    // A positive answer names a thread the filter could not be put on; then it is on none.
    if (result > 0) return { done: false, detail: `a thread of this process could not be put under the filter (thread ${result})` };
    if (result !== 0) return { done: false, detail: lastError(SECCOMP_ERRORS) };
    return { done: true, detail: "seccomp filter on every thread" };
  } catch (error) {
    return { done: false, detail: (error as Error).message };
  }
}
