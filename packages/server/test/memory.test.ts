/**
 * The memory limit of recipes is the worker measuring its recipe processes. On Linux it reads
 * the kernel's own table: the image has no `ps`, and 0.3.0 — which asked `ps` — enforced no
 * limit there.
 */
import { afterAll, describe, expect, test } from "bun:test";

import { treeMemory } from "../src/evaluation/isolation.ts";

const MB = 1024 * 1024;
const started: ReturnType<typeof Bun.spawn>[] = [];
afterAll(() => {
  for (const child of started) child.kill("SIGKILL");
});

/** A process that holds `megabytes` of touched memory, says so, and waits. */
async function holding(megabytes: number, andStarts?: number): Promise<number> {
  const grandchild =
    andStarts === undefined
      ? ""
      : `const inner = Bun.spawn([process.execPath, "-e", ${JSON.stringify(
          `const hold = new Uint8Array(${andStarts} * 1024 * 1024).fill(1); console.log("held"); setInterval(() => hold[0], 1000);`,
        )}], { stdout: "pipe" }); for await (const _ of inner.stdout) break;`;
  const script = `const hold = new Uint8Array(${megabytes} * 1024 * 1024).fill(1); ${grandchild} console.log("held"); setInterval(() => hold[0], 1000);`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "ignore", env: {} });
  started.push(child);
  for await (const _ of child.stdout) break;
  return child.pid;
}

describe.skipIf(process.platform === "win32")("the memory of a process and what it started", () => {
  test("is what the process holds", async () => {
    const small = await treeMemory(await holding(8));
    const large = await treeMemory(await holding(200));
    expect(small).toBeGreaterThan(8 * MB);
    expect(large).toBeGreaterThan(200 * MB);
    expect((large as number) - (small as number)).toBeGreaterThan(150 * MB);
  });

  test("counts the processes it started", async () => {
    expect(await treeMemory(await holding(8, 200))).toBeGreaterThan(208 * MB);
  });

  test("of a process that is gone, is not known", async () => {
    const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
    await child.exited;
    expect(await treeMemory(child.pid)).toBeUndefined();
  });

  test.skipIf(process.platform !== "linux")("on Linux needs no program: it is measured where there is no ps", async () => {
    const pid = await holding(64);
    const path = process.env.PATH;
    process.env.PATH = "/nowhere";
    try {
      expect(Bun.which("ps")).toBeNull();
      expect(await treeMemory(pid)).toBeGreaterThan(64 * MB);
    } finally {
      process.env.PATH = path;
    }
  });
});
