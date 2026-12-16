import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

import type { AttributeValue, RepoInfo } from "./model/index.ts";

function git(dir: string, args: string[]): string | undefined {
  if (!Bun.which("git")) return undefined;
  try {
    const result = Bun.spawnSync(["git", "-C", dir, ...args], { stderr: "ignore" });
    if (result.exitCode !== 0) return undefined;
    const out = result.stdout.toString().trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

/**
 * Describe a local checkout. Branch and commit are read from Git when the directory is a work
 * tree, and are left absent — never invented — when it is not.
 */
export function readLocalRepoInfo(dir: string, attributes: Record<string, AttributeValue> = {}): RepoInfo {
  const root = resolve(dir);
  const name = basename(root);
  const info: RepoInfo = { name, fullName: name, provider: "local", topics: [], languages: [], attributes };

  // Only when the directory is itself the work tree root: a directory nested in some other
  // repository (a test fixture, say) must not inherit that repository's branch and commit.
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  if (top !== undefined && sameDirectory(top, root)) {
    const headSha = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (headSha) info.headSha = headSha;
    const originHead = git(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    const branch = originHead?.replace(/^origin\//, "") ?? git(root, ["branch", "--show-current"]);
    if (branch) info.defaultBranch = branch;
  }
  return info;
}

function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}
