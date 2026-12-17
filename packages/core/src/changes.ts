import { sha256Hex } from "./canonical.ts";
import type { ContentSource } from "./content/types.ts";
import { ChangeSetError } from "./errors.ts";
import { normalizeRepoPath } from "./paths.ts";

export type ChangeOperation =
  { op: "write"; path: string; content: string } | { op: "delete"; path: string } | { op: "move"; from: string; to: string };

/** What a fix produces: an ordered list of file operations. Plain data, nothing else. */
export interface ChangeSet {
  operations: ChangeOperation[];
}

/** The net effect of a change set: new content per path, or null for a deleted file. */
export type ResolvedChanges = Map<string, string | null>;

function safePath(path: unknown, what: string): string {
  if (typeof path !== "string") throw new ChangeSetError(`${what} must be a string`);
  try {
    return normalizeRepoPath(path);
  } catch (error) {
    throw new ChangeSetError(`${what}: ${(error as Error).message}`);
  }
}

/**
 * Validate a change set against the content it applies to and compute its net effect.
 *
 * Rejected: paths outside the repository, an empty change set, deleting or moving a file that
 * does not exist, and a change set whose net effect is nothing at all.
 */
export async function resolveChangeSet(base: ContentSource, changeSet: ChangeSet): Promise<ResolvedChanges> {
  if (!changeSet || !Array.isArray(changeSet.operations)) throw new ChangeSetError("A change set needs a list of operations");
  if (changeSet.operations.length === 0) throw new ChangeSetError("The fix produced an empty change set");

  const state = new Map<string, string | null>();
  const current = async (path: string): Promise<string | null> => {
    if (state.has(path)) return state.get(path) ?? null;
    return (await base.has(path)) ? base.read(path) : null;
  };

  for (const operation of changeSet.operations) {
    switch (operation?.op) {
      case "write": {
        if (typeof operation.content !== "string") throw new ChangeSetError(`write ${operation.path}: content must be a string`);
        state.set(safePath(operation.path, "write path"), operation.content);
        break;
      }
      case "delete": {
        const path = safePath(operation.path, "delete path");
        if ((await current(path)) === null) throw new ChangeSetError(`delete ${path}: the file does not exist`);
        state.set(path, null);
        break;
      }
      case "move": {
        const from = safePath(operation.from, "move source");
        const to = safePath(operation.to, "move target");
        const content = await current(from);
        if (content === null) throw new ChangeSetError(`move ${from}: the file does not exist`);
        state.set(from, null);
        state.set(to, content);
        break;
      }
      default:
        throw new ChangeSetError(`Unknown change operation ${JSON.stringify((operation as { op?: unknown })?.op)}`);
    }
  }

  const effective: ResolvedChanges = new Map();
  for (const [path, content] of state) {
    const original = (await base.has(path)) ? await base.read(path) : null;
    if (original !== content) effective.set(path, content);
  }
  if (effective.size === 0) throw new ChangeSetError("The fix leaves the repository content unchanged");
  return new Map([...effective.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * What identifies a change set wherever it is delivered: a hash of its net effect — paths and
 * the content each ends with — and of nothing else. The commit it was made on, the order of
 * its operations and the time are not part of it.
 */
export function changeSetHash(changes: ResolvedChanges): string {
  const entries = [...changes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `sha256:${sha256Hex(JSON.stringify(entries))}`;
}

/** The name Git gives a file's content: what a provider reports for a file of a commit. */
export function gitBlobSha(content: string | Uint8Array): string {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const hasher = new Bun.CryptoHasher("sha1");
  hasher.update(`blob ${bytes.length}\0`);
  hasher.update(bytes);
  return hasher.digest("hex");
}
