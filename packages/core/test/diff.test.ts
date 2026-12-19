/** The diff of a change set, as `lr fix` prints it and the server stores it: what git would write. */
import { describe, expect, test } from "bun:test";

import { changeSetDiff, unifiedDiff } from "../src/index.ts";

describe("the unified diff of a change", () => {
  test("a new file comes from /dev/null, and a deleted one goes there", () => {
    expect(unifiedDiff({ path: "LICENSE", before: null, after: "MIT\n" })).toBe("--- /dev/null\n+++ b/LICENSE\n@@ -0,0 +1 @@\n+MIT\n");
    expect(unifiedDiff({ path: "old.txt", before: "one\ntwo\n", after: null })).toBe(
      "--- a/old.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two\n",
    );
  });

  test("a changed file shows three lines around each change, and far changes apart", () => {
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    const before = `${lines.join("\n")}\n`;
    const after = `${lines.map((line, index) => (index === 4 || index === 24 ? line.toUpperCase() : line)).join("\n")}\n`;
    expect(unifiedDiff({ path: "a/b.txt", before, after })).toBe(
      [
        "--- a/a/b.txt",
        "+++ b/a/b.txt",
        "@@ -2,7 +2,7 @@",
        " line 2",
        " line 3",
        " line 4",
        "-line 5",
        "+LINE 5",
        " line 6",
        " line 7",
        " line 8",
        "@@ -22,7 +22,7 @@",
        " line 22",
        " line 23",
        " line 24",
        "-line 25",
        "+LINE 25",
        " line 26",
        " line 27",
        " line 28",
        "",
      ].join("\n"),
    );
  });

  test("a last line without its newline is said to be one", () => {
    expect(unifiedDiff({ path: "f", before: "a\nb\n", after: "a\nb" })).toBe(
      "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n-b\n+b\n\\ No newline at end of file\n",
    );
  });

  test("a file that does not change has no diff, and a change set is its files one after the other", () => {
    expect(unifiedDiff({ path: "same", before: "x\n", after: "x\n" })).toBe("");
    const one = { path: "one", before: null, after: "1\n" };
    const two = { path: "two", before: "2\n", after: "two\n" };
    expect(changeSetDiff([one, { path: "same", before: "x\n", after: "x\n" }, two])).toBe(unifiedDiff(one) + unifiedDiff(two));
  });
});
