import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { type Io, main } from "../src/index.ts";

export const SDK_DIR = resolve(import.meta.dir, "../../sdk");

export function tempDir(prefix = "lr-test-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** What `bun install` does in a real control repo, without the network: make the SDK resolvable. */
export function linkSdk(root: string): void {
  mkdirSync(join(root, "node_modules", "@lanterna-rubra"), { recursive: true });
  symlinkSync(SDK_DIR, join(root, "node_modules", "@lanterna-rubra", "sdk"), "dir");
}

export function controlRepo(files: Record<string, string> = {}): string {
  const root = tempDir("lr-control-");
  write(root, { "lanterna-rubra.yml": "apiVersion: lanterna-rubra/v1\nkind: Config\n", ...files });
  linkSdk(root);
  return root;
}

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
  // Test assertions index freely into parsed output.
  json<T = Record<string, any>>(): T;
}

export async function lr(args: string[], cwd: string, env: Record<string, string | undefined> = {}): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    color: false,
    cwd,
    env: {
      ...process.env,
      GITHUB_TOKEN: undefined,
      GH_TOKEN: undefined,
      LR_GITHUB_API_URL: undefined,
      LR_SERVER_URL: undefined,
      LR_API_TOKEN: undefined,
      ...env,
    },
    captureChildren: true,
  };
  const code = await main(args, io);
  const stdout = out.join("\n");
  return { code, stdout, stderr: err.join("\n"), json: () => JSON.parse(stdout) };
}

export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

export function yamlRecipe(id: string, spec: string, extra = ""): string {
  return `apiVersion: lanterna-rubra/v1\nkind: Recipe\nmetadata:\n  id: ${id}\n  version: 1.0.0\n  title: Recipe ${id}\n  severity: medium\n${extra}spec:\n${spec}\n`;
}

export function codeRecipe(id: string, body: string, extra = ""): string {
  return `import { defineRecipe, fail, pass, z } from "@lanterna-rubra/sdk";\nvoid fail; void pass; void z;\nexport default defineRecipe({\n  id: "${id}", version: "1.0.0", title: "Recipe ${id}", description: "d", severity: "medium",\n  ${extra}\n  ${body}\n});\n`;
}
