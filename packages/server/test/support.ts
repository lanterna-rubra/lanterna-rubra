import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FakeFiles } from "@lanterna-rubra/provider-github/fake";

import { landlockVersion, networkCanBeGivenUp } from "../src/evaluation/confine.ts";
import { updateControlRepo } from "../src/testing.ts";

/**
 * Whether the `sandbox` isolation level can be had on this machine: always on macOS, and on
 * Linux when bubblewrap is installed and allowed to create namespaces.
 */
function sandboxWorks(): boolean {
  if (process.platform === "darwin") return true;
  if (process.platform !== "linux") return false;
  const bwrap = Bun.which("bwrap");
  if (!bwrap) return false;
  return Bun.spawnSync([bwrap, "--unshare-all", "--ro-bind", "/", "/", "true"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

/**
 * The isolation levels the suite runs at. `LR_TEST_ISOLATION=sandbox` (set in CI) insists on the
 * sandbox, so that a machine where it silently does not work fails instead of testing less.
 */
export const SANDBOX_AVAILABLE =
  process.env.LR_TEST_ISOLATION === "sandbox" || (process.env.LR_TEST_ISOLATION !== "process" && sandboxWorks());
export const TEST_ISOLATION: "process" | "sandbox" = SANDBOX_AVAILABLE ? "sandbox" : "process";

/**
 * Whether a recipe process gives up the file system here: on Linux, where the kernel has
 * Landlock. `LR_TEST_HARDENING=required` (set in CI) insists, so that a runner whose kernel
 * lacks it fails instead of testing less.
 */
export const FILES_GIVEN_UP = process.platform === "linux" && (process.env.LR_TEST_HARDENING === "required" || landlockVersion() > 0);

/**
 * Whether a recipe process gives up the network here: on Linux, where the kernel has
 * system-call filters that cover every thread. `LR_TEST_HARDENING=required` insists, as above.
 */
export const NETWORK_GIVEN_UP = process.platform === "linux" && (process.env.LR_TEST_HARDENING === "required" || networkCanBeGivenUp());

export const API_TOKEN = "test-token-0123456789abcdef";
export const INTERNAL_TOKEN = "internal-0123456789abcdef";

export function appKeys(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

const yaml = (id: string, title: string, check: string) => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ${id}
  version: 1.0.0
  title: ${title}
  description: ${title}.
  severity: medium
spec:
  check:
${check}
`;

/**
 * The files of a control repo that exercises the whole catalog build: a configuration, three
 * declarative recipes — one of them with a fix — and a code recipe that needs a dependency
 * installed from the lockfile.
 */
export async function controlRepoFiles(config: string): Promise<FakeFiles> {
  const files: Record<string, string> = {
    "lanterna-rubra.yml": config,
    "package.json": `${JSON.stringify({ name: "control", private: true, type: "module", dependencies: { "owners-helper": "file:./vendor/owners-helper" } }, null, 2)}\n`,
    "vendor/owners-helper/package.json": `${JSON.stringify({ name: "owners-helper", version: "1.0.0", type: "module", main: "index.js" })}\n`,
    "vendor/owners-helper/index.js": `export function handles(text) { return [...text.matchAll(/@([A-Za-z0-9-]+)/g)].map((match) => match[1]); }\n`,
    "recipes/has-readme.yml": yaml("has-readme", "Repository has a README", "    fileExists: README.md"),
    "recipes/has-ci.yml": yaml("has-ci", "Repository has a CI workflow", '    fileExists: ".github/workflows/*.yml"'),
    "recipes/gitignore-exists.yml": `${yaml("gitignore-exists", "Repository has a .gitignore", "    fileExists: .gitignore")}  fix:
    title: Add a .gitignore
    body: Files that are built or local do not belong in the history.
    createFile: { path: .gitignore, content: ".DS_Store" }
`,
    "recipes/codeowners-are-members/recipe.ts": `import { handles } from "owners-helper";
export default {
  id: "codeowners-are-members",
  version: "1.0.0",
  title: "Code owners are members of the organization",
  description: "Everyone named in CODEOWNERS is still a member.",
  severity: "high",
  inputs: ["content", "org"],
  appliesTo: { fileExists: "CODEOWNERS" },
  async check(ctx) {
    const missing = [];
    for (const handle of handles(await ctx.files.read("CODEOWNERS"))) if (!(await ctx.org.exists(handle))) missing.push(handle);
    return missing.length === 0 ? { status: "pass" } : { status: "fail", message: missing.join(", ") + " left the organization" };
  },
};
`,
  };
  // The lockfile is produced the way a person would produce it: by installing.
  const scratch = await mkdtemp(join(tmpdir(), "lr-control-lock-"));
  try {
    await updateControlRepo(scratch, files);
    const install = Bun.spawnSync([process.execPath, "install", "--ignore-scripts"], {
      cwd: scratch,
      env: { ...process.env, BUN_BE_BUN: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (install.exitCode !== 0) throw new Error(`bun install failed: ${install.stderr.toString()}`);
    files["bun.lock"] = await readFile(join(scratch, "bun.lock"), "utf8");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return files;
}

export async function until<T>(probe: () => Promise<T | undefined | false | null>, timeoutMs = 60_000, intervalMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
