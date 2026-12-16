import type { FileEntry } from "../model/index.ts";

/**
 * The files of one repository at one point in time, as the engine sees them.
 * Paths given to a content source are already normalized (see `paths.ts`).
 */
export interface ContentSource {
  /** Every file, sorted by path. */
  list(): Promise<FileEntry[]>;
  /** True when `path` is a file. */
  has(path: string): Promise<boolean>;
  /** Text content of a file. Throws `FileNotFoundError` when it is not one. */
  read(path: string): Promise<string>;
}

export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
