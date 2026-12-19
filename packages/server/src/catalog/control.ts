import { cp, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { readLocalRepoInfo, type ScmProvider, sha256Hex } from "@lanterna-rubra/core";

import type { ControlSnapshot, ControlSource } from "../deps.ts";

const IGNORED = new Set(["node_modules", ".git", ".lanterna-rubra"]);

async function walk(root: string, directory = root, out: string[] = []): Promise<string[]> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (IGNORED.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(root, path, out);
    else if (entry.isFile()) out.push(relative(root, path).split(sep).join("/"));
  }
  return out;
}

/** Hash of the files of a directory — paths and contents — leaving out what is not source. */
export async function directoryKey(root: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const file of (await walk(root)).sort()) {
    hasher.update(`${file}\n`);
    hasher.update(await readFile(join(root, file)));
    hasher.update("\n");
  }
  return hasher.digest("hex");
}

/**
 * A control repo that is a directory on this machine. For trying the server out and for tests:
 * the directory is used as it is, with whatever dependencies are installed in it, and a new
 * catalog version is built whenever its files change.
 */
export function directoryControlSource(path: string): ControlSource {
  const root = resolve(path);
  return {
    describe: () => root,
    at: (ref) => gitRefSource(root, ref),
    async resolve(): Promise<ControlSnapshot> {
      const info = await stat(root).catch(() => undefined);
      if (!info?.isDirectory()) throw new Error(`The control repo directory ${root} does not exist`);
      const snapshot: ControlSnapshot = {
        key: `directory:${await directoryKey(root)}`,
        preinstalled: true,
        fetch: async () => root,
      };
      const commit = readLocalRepoInfo(root).headSha;
      if (commit !== undefined) snapshot.commit = commit;
      return snapshot;
    },
  };
}

async function git(root: string, args: string[]): Promise<{ code: number; stdout: Uint8Array; stderr: string }> {
  const child = Bun.spawn(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    // Nothing of the user's or the system's configuration decides what a ref means here.
    env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).bytes(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr: stderr.trim() };
}

/** What a ref may look like. Nothing that git would read as an option, a range or a path. */
export const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/**
 * A directory control repo as it is committed at a ref. The working directory is left alone:
 * the files of the commit are written elsewhere, without its dependencies, like the files of a
 * control repo that lives with a provider.
 */
function gitRefSource(root: string, ref: string): ControlSource {
  return {
    describe: () => `${root}@${ref}`,
    async resolve(): Promise<ControlSnapshot> {
      if (!REF_PATTERN.test(ref) || ref.includes("..")) throw new Error(`"${ref}" is not the name of a branch, a tag or a commit`);
      const found = await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      if (found.code !== 0) {
        const inside = await git(root, ["rev-parse", "--git-dir"]);
        throw new Error(
          inside.code === 0
            ? `The control repo has no branch, tag or commit "${ref}"`
            : `The control repo directory ${root} is not a git repository: it has no refs to preview`,
        );
      }
      const commit = new TextDecoder().decode(found.stdout).trim();
      return {
        key: `git:${root}@${commit}`,
        commit,
        preinstalled: false,
        async fetch(directory) {
          await mkdir(directory, { recursive: true });
          const archive = await git(root, ["archive", "--format=tar", commit]);
          if (archive.code !== 0) throw new Error(`git archive failed: ${archive.stderr}`);
          const tar = Bun.spawn(["tar", "-x", "-C", directory], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
          tar.stdin.write(archive.stdout);
          await tar.stdin.end();
          const [stderr, code] = await Promise.all([new Response(tar.stderr).text(), tar.exited]);
          if (code !== 0) throw new Error(`The files of ${commit} could not be unpacked: ${stderr.trim()}`);
          return directory;
        },
      };
    },
  };
}

/** A control repo that lives with a provider: the tracked branch is resolved to a commit and fetched like any repository. */
export function providerControlSource(provider: ScmProvider, fullName: string, ref?: string): ControlSource {
  return {
    describe: () => `${provider.id}:${fullName}${ref ? `@${ref}` : ""}`,
    at: (other) => providerControlSource(provider, fullName, other),
    async resolve(): Promise<ControlSnapshot> {
      let sha: string | undefined;
      if (ref !== undefined) {
        sha = await provider.resolveCommit(fullName, ref);
      } else {
        const repository = await provider.getRepository(fullName);
        if (!repository) throw new Error(`The control repo ${fullName} does not exist or cannot be read with the configured credentials`);
        sha = repository.headSha;
        if (sha === undefined) throw new Error(`The control repo ${fullName} is empty`);
      }
      const commit = sha;
      return {
        key: `${provider.id}:${fullName}@${commit}`,
        commit,
        preinstalled: false,
        async fetch(directory) {
          await provider.materialize({ fullName, sha: commit }, directory);
          return directory;
        },
      };
    },
  };
}

/** Copy a directory's source files elsewhere. Exposed for tests that serve a directory through a provider. */
export async function copySource(from: string, to: string): Promise<void> {
  await cp(from, to, { recursive: true, filter: (source) => !IGNORED.has(source.split(sep).pop() ?? "") });
}

export { sha256Hex as controlHash };
