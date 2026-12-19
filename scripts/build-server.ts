/**
 * Compile `lanterna-rubra`, the server, into standalone executables.
 *
 *   bun run scripts/build-server.ts            # this machine's platform
 *   bun run scripts/build-server.ts --all      # every release target
 *   bun run scripts/build-server.ts --target bun-linux-arm64
 *
 * Output: dist/lanterna-rubra-<os>-<arch>. The container image is built from the Linux ones.
 * Cross-compiling makes Bun fetch the runtime of the other platform on first use.
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { buildUi } from "../packages/ui/build.ts";

/** The server is released for Linux; other platforms are for development. */
export const SERVER_TARGETS = ["bun-linux-x64", "bun-linux-arm64"] as const;

const root = resolve(import.meta.dir, "..");
const entry = join(root, "packages/server/src/bin.ts");
const outDir = join(root, "dist");

export function hostTarget(): string {
  const os = process.platform === "win32" ? "windows" : process.platform;
  return `bun-${os}-${process.arch}`;
}

export function outputPath(target: string): string {
  return join(outDir, `${target.replace(/^bun-/, "lanterna-rubra-")}${target.includes("windows") ? ".exe" : ""}`);
}

async function build(target: string): Promise<string> {
  const outfile = outputPath(target);
  // Bytecode is compiled here and carried in the executable, so that a start parses nothing:
  // a process starts in about half the time, and a recipe process is started for every job.
  // The format is named because bytecode alone means CommonJS, which has no top-level await.
  const child = Bun.spawn(
    [
      process.execPath,
      "build",
      "--compile",
      "--bytecode",
      "--format=esm",
      "--minify-syntax",
      `--target=${target}`,
      entry,
      "--outfile",
      outfile,
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`Building ${target} failed:\n${stdout}${stderr}`);
  return outfile;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const targets = args.includes("--all")
    ? [...SERVER_TARGETS]
    : args.flatMap((arg, index) => (arg === "--target" && args[index + 1] ? [args[index + 1] as string] : []));
  if (targets.length === 0) targets.push(hostTarget());

  await mkdir(outDir, { recursive: true });
  // The executable carries the web UI, so the UI is built first.
  const ui = await buildUi();
  console.log(`web UI             ${ui.files.length} files, ${(ui.files.reduce((sum, file) => sum + file.bytes, 0) / 1024).toFixed(0)} KB`);
  let failed = false;
  for (const target of targets) {
    try {
      const outfile = await build(target);
      const size = (Bun.file(outfile).size / 1024 / 1024).toFixed(1);
      console.log(`${target.padEnd(18)} ${outfile}  (${size} MB)`);
    } catch (error) {
      failed = true;
      console.error((error as Error).message);
    }
  }
  if (failed) process.exit(1);
}
