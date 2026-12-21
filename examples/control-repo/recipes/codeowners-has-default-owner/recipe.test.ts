import { testRecipe } from "@lanterna-rubra/sdk/testing";

import recipe from "./recipe.ts";

// The dependency is a recipe of a package, so its result is supplied instead of running it.
const found = (path: string) => ({ "ownership.ownership-codeowners-exists": { status: "pass" as const, data: { path } } });

testRecipe(recipe, {
  "passes with a default owner": {
    files: { ".github/CODEOWNERS": "*       @acme/platform\n/docs/  @acme/writers\n" },
    deps: found(".github/CODEOWNERS"),
    expect: "pass",
  },
  "fails when only some paths have owners": {
    files: { CODEOWNERS: "/docs/ @acme/writers\n" },
    deps: found("CODEOWNERS"),
    expect: "fail",
    message: /^CODEOWNERS has no "\*" rule/,
  },
  "fails when the default rule names nobody": {
    files: { CODEOWNERS: "* @acme/platform\n*\n" },
    deps: found("CODEOWNERS"),
    expect: "fail",
    message: 'CODEOWNERS has a "*" rule, but it names no owner.',
    evidence: [{ path: "CODEOWNERS", line: 2 }],
  },
  "is blocked when there is no CODEOWNERS file": {
    files: { "README.md": "# x" },
    deps: { "ownership.ownership-codeowners-exists": { status: "fail" } },
    expect: "blocked",
  },
});
