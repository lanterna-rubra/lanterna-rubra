import { describe, expect, test } from "bun:test";

import { inert } from "../src/remediation/fixes.ts";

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
