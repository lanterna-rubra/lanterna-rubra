import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { FileNotFoundError, FileTooLargeError } from "../errors.ts";
import type { FileEntry } from "../model/index.ts";
import { comparePaths, type ContentSource, DEFAULT_MAX_FILE_BYTES } from "./types.ts";

export interface DirectoryContentOptions {
  /** Reads above this size fail instead of exhausting memory. */
  maxFileBytes?: number;
  /**
   * How files are enumerated.
   * - `git` (default when the directory is a Git work tree and `git` is installed): tracked files
   *   plus untracked files that are not ignored. This is the closest local equivalent of what the
   *   provider's archive of a commit contains, while still seeing work in progress.
   * - `walk`: every file under the directory except `.git`.
   */
  enumerate?: "auto" | "git" | "walk";
}

/**
 * A directory on disk as repository content. Read-only.
 *
 * Nothing outside the directory is reachable: symlinks whose target is outside are not listed and
 * cannot be read, and `.git` is never visible.
 */
export class DirectoryContent implements ContentSource {
  readonly root: string;
  private readonly maxFileBytes: number;
  private readonly enumerate: "auto" | "git" | "walk";
  private index: Promise<Map<string, FileEntry>> | undefined;

  constructor(root: string, options: DirectoryContentOptions = {}) {
    this.root = resolve(root);
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.enumerate = options.enumerate ?? "auto";
  }

  async list(): Promise<FileEntry[]> {
    return [...(await this.load()).values()];
  }

  async has(path: string): Promise<boolean> {
    return (await this.load()).has(path);
  }

  async read(path: string): Promise<string> {
    const entry = (await this.load()).get(path);
    if (!entry) throw new FileNotFoundError(path);
    if (entry.size > this.maxFileBytes) throw new FileTooLargeError(path, entry.size, this.maxFileBytes);
    return Bun.file(join(this.root, path)).text();
  }

  private load(): Promise<Map<string, FileEntry>> {
    this.index ??= this.buildIndex();
    return this.index;
  }

  private async buildIndex(): Promise<Map<string, FileEntry>> {
    const realRoot = await realpath(this.root);
    let candidates: string[] | undefined;
    if (this.enumerate !== "walk") candidates = await gitFiles(realRoot);
    if (candidates === undefined) {
      if (this.enumerate === "git") throw new Error(`${this.root} is not a Git work tree, or git is not installed`);
      candidates = await walkFiles(realRoot);
    }

    const entries: FileEntry[] = [];
    for (const path of candidates) {
      if (path === ".git" || path.startsWith(".git/")) continue;
      const size = await sizeIfInside(realRoot, path);
      if (size !== undefined) entries.push({ path, size });
    }
    entries.sort((a, b) => comparePaths(a.path, b.path));
    return new Map(entries.map((entry) => [entry.path, entry]));
  }
}

/** Size of a regular file that really lives inside the root; undefined otherwise. */
async function sizeIfInside(realRoot: string, path: string): Promise<number | undefined> {
  const absolute = join(realRoot, path);
  try {
    const link = await lstat(absolute);
    if (link.isSymbolicLink()) {
      const target = await realpath(absolute);
      if (target !== realRoot && !target.startsWith(realRoot + sep)) return undefined;
      const info = await stat(target);
      return info.isFile() ? info.size : undefined;
    }
    return link.isFile() ? link.size : undefined;
  } catch {
    return undefined;
  }
}

async function walkFiles(realRoot: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (prefix === "" && entry.name === ".git") continue;
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await visit(join(dir, entry.name), relative);
      else out.push(relative);
    }
  };
  await visit(realRoot, "");
  return out;
}

/** Tracked and untracked-but-not-ignored files, or undefined when Git cannot answer. */
async function gitFiles(realRoot: string): Promise<string[] | undefined> {
  if (!Bun.which("git")) return undefined;
  try {
    const inside = Bun.spawnSync(["git", "-C", realRoot, "rev-parse", "--show-toplevel"], { stderr: "ignore" });
    if (inside.exitCode !== 0) return undefined;
    // Only trust Git when the directory is itself the work tree root; a fixture directory nested
    // inside some other repository must be walked, not filtered by that repository's ignore rules.
    if ((await realpath(inside.stdout.toString().trim())) !== realRoot) return undefined;
    const listed = Bun.spawnSync(
      ["git", "-C", realRoot, "-c", "core.quotepath=off", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { stderr: "ignore" },
    );
    if (listed.exitCode !== 0) return undefined;
    return [...new Set(listed.stdout.toString().split("\0").filter(Boolean))];
  } catch {
    return undefined;
  }
}
