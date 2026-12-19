import { describe, expect, test } from "bun:test";

import { isValidOwner, parseCodeowners } from "../src/parsers/index.ts";

describe("parseCodeowners", () => {
  test("entries carry line numbers, patterns and owners", () => {
    const parsed = parseCodeowners(
      [
        "# Global owners",
        "*       @alice @acme/platform",
        "",
        "/docs/  docs@example.com   # inline comment",
        "*.js",
        "  /src/**/*.ts\t@bob  ",
      ].join("\n"),
    );
    expect(parsed.problems).toEqual([]);
    expect(parsed.entries).toEqual([
      { line: 2, pattern: "*", owners: ["@alice", "@acme/platform"] },
      { line: 4, pattern: "/docs/", owners: ["docs@example.com"] },
      { line: 5, pattern: "*.js", owners: [] },
      { line: 6, pattern: "/src/**/*.ts", owners: ["@bob"] },
    ]);
  });

  test("escaped spaces and hashes stay in the pattern", () => {
    const parsed = parseCodeowners("/my\\ docs/\\#notes.md @alice\r\n");
    expect(parsed.entries).toEqual([{ line: 1, pattern: "/my\\ docs/\\#notes.md", owners: ["@alice"] }]);
  });

  test("malformed lines are reported, not thrown", () => {
    const parsed = parseCodeowners(["@alice", "* alice", "*.md @ok not-an-owner @-bad", "!vendor/ @alice", "/ok/ @fine"].join("\n"));
    expect(parsed.entries).toEqual([{ line: 5, pattern: "/ok/", owners: ["@fine"] }]);
    expect(parsed.problems.map((p) => `${p.line}: ${p.problem}`)).toEqual([
      "1: the line starts with an owner (@alice) instead of a path pattern",
      "2: invalid owner alice: expected @user, @org/team or an e-mail address",
      "3: invalid owners not-an-owner, @-bad: expected @user, @org/team or an e-mail address",
      "4: negated patterns (!) are not supported in CODEOWNERS",
    ]);
  });

  test("an empty or comment-only file has no entries and no problems", () => {
    expect(parseCodeowners("")).toEqual({ entries: [], problems: [] });
    expect(parseCodeowners("# nothing here\n\n   \n")).toEqual({ entries: [], problems: [] });
  });

  test("isValidOwner", () => {
    for (const ok of ["@a", "@alice-b", "@acme/platform", "@acme/team.sub_1", "a.b@example.com"]) expect(isValidOwner(ok)).toBe(true);
    for (const bad of ["alice", "@", "@-x", "@x-", "@a/", "@a b", "a@b"]) expect(isValidOwner(bad)).toBe(false);
  });

  test("isValidOwner: an address is something, an @, and a name with a dot inside it", () => {
    for (const ok of ["a@b.c", "a@b.c.d", "a.b@c.d", "a@b..c", "a@.b.c"]) expect(isValidOwner(ok)).toBe(true);
    for (const bad of ["a@b.", "a@.b", "a@.", "@b.c", "a@b@c.d", "a b@c.d", "a@b .c"]) expect(isValidOwner(bad)).toBe(false);
  });

  test("isValidOwner: a long run of dots is answered at once", () => {
    const started = performance.now();
    expect(isValidOwner(`!@!.${"!.".repeat(100_000)}@`)).toBe(false);
    expect(isValidOwner(`!@!.${"!.".repeat(100_000)}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
