/**
 * Compile `lr` into standalone executables.
 *
 *   bun run scripts/build-cli.ts            # this machine's platform
 *   bun run scripts/build-cli.ts --all      # every release target
 *   bun run scripts/build-cli.ts --target bun-linux-arm64
 *
 * Output: dist/lr-<os>-<arch>[.exe]. Cross-compiling makes Bun fetch the runtime of the
 * other platform on first use.
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

export const RELEASE_TARGETS = ["bun-linux-x64", "bun-linux-arm64", "bun-darwin-arm64", "bun-windows-x64"] as const;

const root = resolve(import.meta.dir, "..");
const entry = join(root, "packages/cli/src/bin.ts");
const outDir = join(root, "dist");

export function hostTarget(): string {
  const os = process.platform === "win32" ? "windows" : process.platform;
  return `bun-${os}-${process.arch}`;
}

export function outputPath(target: string): string {
  return join(outDir, `${target.replace(/^bun-/, "lr-")}${target.includes("windows") ? ".exe" : ""}`);
}

async function build(target: string): Promise<string> {
  const outfile = outputPath(target);
  const child = Bun.spawn([process.execPath, "build", "--compile", "--minify-syntax", `--target=${target}`, entry, "--outfile", outfile], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`Building ${target} failed:\n${stdout}${stderr}`);
  return outfile;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const targets = args.includes("--all")
    ? [...RELEASE_TARGETS]
    : args.flatMap((arg, index) => (arg === "--target" && args[index + 1] ? [args[index + 1] as string] : []));
  if (targets.length === 0) targets.push(hostTarget());

  await mkdir(outDir, { recursive: true });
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
