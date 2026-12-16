import { existsSync } from "node:fs";
import { join } from "node:path";

import { discoverRecipeFiles } from "@lanterna-rubra/core";

import { EXIT, type Io, UsageError } from "../io.ts";
import { requireControlRepo } from "../workspace.ts";

/** The command line that runs the test runner, and the environment it needs. */
export function testRunnerCommand(args: string[]): { cmd: string[]; env: Record<string, string> } {
  // `process.execPath` is Bun itself, or the compiled `lr` — which is Bun with this program
  // attached, and behaves as plain Bun when told to. Either way no separate Bun is needed.
  return { cmd: [process.execPath, "test", ...args], env: { BUN_BE_BUN: "1" } };
}

export async function testCommand(
  flags: { "control-repo"?: string },
  positionals: string[],
  passthrough: string[],
  io: Io,
): Promise<number> {
  const root = requireControlRepo(io.cwd, flags["control-repo"]);
  if (!existsSync(join(root, "node_modules", "@lanterna-rubra", "sdk"))) {
    throw new UsageError(`The recipe SDK is not installed in ${root}. Run \`bun install\` there first.`);
  }

  // `lr test <id>` narrows to the tests that sit with that recipe.
  const filters: string[] = [];
  if (positionals.length > 0) {
    const files = await discoverRecipeFiles(root);
    const all = [...files.code, ...files.yaml];
    for (const id of positionals) {
      const inDirectory = all.some((file) => file.startsWith(`recipes/${id}/`));
      const single = all.some((file) => new RegExp(`^recipes/${id}\\.[a-z]+$`).test(file));
      if (!inDirectory && !single) throw new UsageError(`No recipe found at recipes/${id}/ or recipes/${id}.*`);
      if (inDirectory) filters.push(`./recipes/${id}/`);
      if (single) filters.push(`./recipes/${id}.test`);
    }
  } else {
    filters.push("./recipes/");
  }

  const { cmd, env } = testRunnerCommand([...filters, ...passthrough]);
  const stdio = io.captureChildren ? "pipe" : "inherit";
  const child = Bun.spawn(cmd, { cwd: root, env: { ...io.env, ...env }, stdin: "inherit", stdout: stdio, stderr: stdio });
  if (io.captureChildren) {
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout as ReadableStream).text(),
      new Response(child.stderr as ReadableStream).text(),
    ]);
    if (stdout) io.out(stdout.trimEnd());
    if (stderr) io.err(stderr.trimEnd());
  }
  const code = await child.exited;
  // The test runner's own exit code, unchanged.
  return code === 0 ? EXIT.ok : code;
}
