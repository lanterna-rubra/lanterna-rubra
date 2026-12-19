import type { ResolvedChanges } from "./changes.ts";

export type ChangeAction = "create" | "modify" | "delete";

/** One file of a change set, with what it was before. */
export interface DescribedChange {
  path: string;
  action: ChangeAction;
  before: string | null;
  after: string | null;
}

/** The files a change set touches, in path order, each with the content it replaces. */
export async function describeChanges(
  changes: ResolvedChanges,
  read: (path: string) => Promise<string | null>,
): Promise<DescribedChange[]> {
  const out: DescribedChange[] = [];
  for (const [path, after] of changes) {
    const before = await read(path);
    out.push({ path, action: after === null ? "delete" : before === null ? "create" : "modify", before, after });
  }
  return out;
}

/**
 * The unified diff of one file, as `lr fix` prints it and as the server stores it: what
 * `diff -u` and git write, three lines of context. Empty for a file that does not change.
 */
export function unifiedDiff(change: Pick<DescribedChange, "path" | "before" | "after">): string {
  return Bun.diff.createPatch(change.before ?? "", change.after ?? "", {
    oldFileName: change.before === null ? "/dev/null" : `a/${change.path}`,
    newFileName: change.after === null ? "/dev/null" : `b/${change.path}`,
    context: 3,
  });
}

/** The diff of a whole change set: the diffs of its files, one after the other. */
export function changeSetDiff(changes: readonly Pick<DescribedChange, "path" | "before" | "after">[]): string {
  return changes.map(unifiedDiff).join("");
}
