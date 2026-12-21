import { describe, expect, test } from "bun:test";

import { branchFor, inert } from "../src/remediation/fixes.ts";

describe("text made inert for a pull request", () => {
  test("it neither begins a comment nor ends one, in either of the ways a comment ends", () => {
    const text = inert("before <!-- inside --> between --!> after");
    expect(text).not.toContain("<!--");
    expect(text).not.toContain("-->");
    expect(text).not.toContain("--!>");
    expect(text).not.toMatch(/[<>]/);
    expect(text).toBe("before &lt;\\!-- inside --\\&gt; between --!\\&gt; after");
  });

  test("it mentions nobody, refers to no issue and closes none", () => {
    const text = inert("thanks @alice, see #12, fixes #13");
    expect(text).not.toContain("@alice");
    expect(text).not.toMatch(/#\d/);
    expect(text).not.toMatch(/fixes #/);
  });
});

describe("the branch of a recipe's fix", () => {
  test("a recipe of the control repo has its id; a package's has its namespace, two dashes, and its id", () => {
    expect(branchFor("has-license")).toBe("lanterna-rubra/has-license");
    expect(branchFor("docs.readme-exists")).toBe("lanterna-rubra/docs--readme-exists");
    // No id has two dashes in a row, so no two recipes share a branch; and none ends as a lock file does.
    expect(branchFor("docs.lock")).toBe("lanterna-rubra/docs--lock");
  });
});
