import { expect, test } from "bun:test";

import { testRecipe } from "@lanterna-rubra/sdk/testing";

import codeownersExists from "../codeowners-exists/recipe.ts";
import recipe, { removeOwnersFromLine } from "./recipe.ts";

const org = { members: ["alice", "bob"], teams: { platform: ["alice"], payments: ["bob"] } };

testRecipe(
  recipe,
  {
    "passes when every owner is a member or a team": {
      files: { CODEOWNERS: "*       @alice @acme/platform\n/pay/   @Bob @acme/payments\n" },
      expect: "pass",
      org,
    },
    "e-mail owners are left alone": { files: { CODEOWNERS: "* someone@example.com @alice\n" }, expect: "pass", org },
    "fails for a former member and a deleted team, and removes exactly those": {
      files: {
        ".github/CODEOWNERS": "# Owners\n*        @alice @mallory   # default\n/legacy/ @acme/old-team @bob\n/docs/   @alice\n",
      },
      expect: "fail",
      message: ".github/CODEOWNERS names 2 owners not in the organization: @mallory, @acme/old-team",
      evidence: [
        { path: ".github/CODEOWNERS", line: 2, detail: "@mallory is not in the organization" },
        { path: ".github/CODEOWNERS", line: 3, detail: "@acme/old-team is not in the organization" },
      ],
      org,
      fix: {
        files: { ".github/CODEOWNERS": "# Owners\n*        @alice   # default\n/legacy/ @bob\n/docs/   @alice\n" },
      },
    },
    "an owner that is a prefix of another is not confused with it": {
      files: { CODEOWNERS: "* @al @alice\n" },
      expect: "fail",
      org,
      fix: { files: { CODEOWNERS: "* @alice\n" } },
    },
    "is blocked when there is no CODEOWNERS file": { files: {}, expect: "blocked", org },
  },
  { with: [codeownersExists] },
);

// The dependency's result can also be supplied directly.
testRecipe(recipe, {
  "reads the file from wherever the dependency found it": {
    files: { "docs/CODEOWNERS": "* @ghost\n" },
    expect: "fail",
    org,
    deps: { "codeowners-exists": { status: "pass", data: { path: "docs/CODEOWNERS" } } },
  },
});

test("removeOwnersFromLine keeps pattern, spacing and comments", () => {
  expect(removeOwnersFromLine("/src/  @a @b @c  # note", ["@b"])).toBe("/src/  @a @c  # note");
  expect(removeOwnersFromLine("/src/ @a.b @axb", ["@a.b"])).toBe("/src/ @axb");
  expect(removeOwnersFromLine("* @only", ["@only"])).toBe("*");
});
