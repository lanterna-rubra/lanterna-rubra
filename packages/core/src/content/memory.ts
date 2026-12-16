import { FileNotFoundError } from "../errors.ts";
import type { FileEntry } from "../model/index.ts";
import { normalizeRepoPath } from "../paths.ts";
import { comparePaths, type ContentSource } from "./types.ts";

/** Content held in memory. Used by tests and by inline fixtures. */
export class MemoryContent implements ContentSource {
  private readonly files = new Map<string, string>();

  constructor(files: Record<string, string> = {}) {
    for (const [path, content] of Object.entries(files)) this.files.set(normalizeRepoPath(path), content);
  }

  async list(): Promise<FileEntry[]> {
    return [...this.files.entries()]
      .map(([path, content]) => ({ path, size: Buffer.byteLength(content) }))
      .sort((a, b) => comparePaths(a.path, b.path));
  }

  async has(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  async read(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) throw new FileNotFoundError(path);
    return content;
  }
}
