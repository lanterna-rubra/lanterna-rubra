/** A unified diff, taken apart for showing: its files, their hunks, and each line with what it is. */

export interface DiffLine {
  kind: "add" | "remove" | "context" | "note";
  text: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  action: "create" | "modify" | "delete";
  added: number;
  removed: number;
  hunks: DiffHunk[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const nameOf = (line: string): string | null => {
  const name = line.slice(4).split("\t")[0] ?? "";
  return name === "/dev/null" ? null : name.replace(/^[ab]\//, "");
};

/**
 * Parse a diff as the server stores it. Lines are counted off against each hunk's header, so a
 * removed line that happens to begin with `-- ` is never taken for the start of a file.
 */
export function parseDiff(text: string): DiffFile[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const files: DiffFile[] = [];
  let index = 0;
  while (index < lines.length) {
    const from = lines[index] as string;
    const to = lines[index + 1];
    if (!from.startsWith("--- ") || to === undefined || !to.startsWith("+++ ")) {
      index++;
      continue;
    }
    const before = nameOf(from);
    const after = nameOf(to);
    const file: DiffFile = {
      path: after ?? before ?? "",
      action: before === null ? "create" : after === null ? "delete" : "modify",
      added: 0,
      removed: 0,
      hunks: [],
    };
    files.push(file);
    index += 2;
    for (let header = HUNK.exec(lines[index] ?? ""); header; header = HUNK.exec(lines[index] ?? "")) {
      const hunk: DiffHunk = { header: lines[index] as string, lines: [] };
      file.hunks.push(hunk);
      index++;
      let old = Number(header[2] ?? "1");
      let fresh = Number(header[4] ?? "1");
      while (index < lines.length && (old > 0 || fresh > 0 || (lines[index] as string).startsWith("\\"))) {
        const line = lines[index] as string;
        const mark = line[0];
        if (mark === "+") {
          hunk.lines.push({ kind: "add", text: line.slice(1) });
          file.added++;
          fresh--;
        } else if (mark === "-") {
          hunk.lines.push({ kind: "remove", text: line.slice(1) });
          file.removed++;
          old--;
        } else if (mark === "\\") {
          hunk.lines.push({ kind: "note", text: line.slice(2) });
        } else {
          hunk.lines.push({ kind: "context", text: line.slice(1) });
          old--;
          fresh--;
        }
        index++;
      }
      // "\ No newline at end of file" may follow the last line of a hunk.
      while ((lines[index] ?? "").startsWith("\\")) {
        hunk.lines.push({ kind: "note", text: (lines[index] as string).slice(2) });
        index++;
      }
    }
  }
  return files;
}
