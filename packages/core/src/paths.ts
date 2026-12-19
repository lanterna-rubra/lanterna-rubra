import { PathError } from "./errors.ts";

/**
 * Normalize a repository-relative path and refuse anything that could leave the repository:
 * absolute paths, drive letters, `..` segments, and the `.git` directory.
 */
export function normalizeRepoPath(input: string): string {
  const segments = splitRepoPath(input);
  if (segments.length === 0) throw new PathError(`Path does not name a file: ${JSON.stringify(input)}`);
  return segments.join("/");
}

/**
 * An address without the slashes at its end, so that a path can be joined to it with one.
 *
 * By counting, not by a pattern: `/\/+$/` looks again at every run of slashes that is not at
 * the end, and takes time that grows with the square of their number.
 */
export function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end--;
  return text.slice(0, end);
}

/** Like `normalizeRepoPath`, but the empty path (the repository root) is allowed. */
export function normalizeRepoDir(input: string | undefined): string {
  if (input === undefined || input === "" || input === "." || input === "./") return "";
  return splitRepoPath(input).join("/");
}

function splitRepoPath(input: string): string[] {
  if (typeof input !== "string") throw new PathError(`Path must be a string, got ${typeof input}`);
  if (input.includes("\0")) throw new PathError("Path contains a NUL byte");
  const path = input.replaceAll("\\", "/");
  if (path.startsWith("/") || /^[a-zA-Z]:\//.test(path) || /^[a-zA-Z]:$/.test(path)) {
    throw new PathError(`Absolute paths are not allowed: ${input}`);
  }
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") throw new PathError(`Path leaves the repository root: ${input}`);
    out.push(segment);
  }
  if (out[0]?.toLowerCase() === ".git") throw new PathError("The .git directory is not accessible");
  return out;
}

const GLOB_CHARS = /[*?[\]{}]/;

export function isGlob(pattern: string): boolean {
  return GLOB_CHARS.test(pattern);
}

/** Match repository paths against a glob. Dotfiles are matched like any other file. */
export function matchGlob(pattern: string, paths: readonly string[]): string[] {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
    throw new PathError(`Glob leaves the repository root: ${pattern}`);
  }
  const glob = new Bun.Glob(normalized);
  return paths.filter((path) => glob.match(path));
}
