import { FileNotFoundError } from "../errors.ts";
import type { FileEntry } from "../model/index.ts";
import { type ContentSource, comparePaths } from "./types.ts";

/**
 * A content source with a set of file changes laid over it. Nothing is written anywhere: this is
 * how a fix is verified before it is allowed to become a pull request.
 *
 * `changes` maps a path to its new content, or to `null` when the file is deleted.
 */
export class OverlayContent implements ContentSource {
  constructor(
    private readonly base: ContentSource,
    private readonly changes: ReadonlyMap<string, string | null>,
  ) {}

  async list(): Promise<FileEntry[]> {
    const entries = new Map<string, FileEntry>();
    for (const entry of await this.base.list()) entries.set(entry.path, entry);
    for (const [path, content] of this.changes) {
      if (content === null) entries.delete(path);
      else entries.set(path, { path, size: Buffer.byteLength(content) });
    }
    return [...entries.values()].sort((a, b) => comparePaths(a.path, b.path));
  }

  async has(path: string): Promise<boolean> {
    const change = this.changes.get(path);
    if (change !== undefined) return change !== null;
    return this.base.has(path);
  }

  async read(path: string): Promise<string> {
    const change = this.changes.get(path);
    if (change === null) throw new FileNotFoundError(path);
    if (change !== undefined) return change;
    return this.base.read(path);
  }
}
