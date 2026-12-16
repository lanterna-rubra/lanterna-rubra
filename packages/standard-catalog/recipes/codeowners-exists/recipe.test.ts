import { testRecipe } from "@lanterna-rubra/sdk/testing";

import recipe from "./recipe.ts";

testRecipe(recipe, {
  "passes when CODEOWNERS is under .github": { fixture: "fixtures/in-dot-github", expect: "pass", data: { path: ".github/CODEOWNERS" } },
  "passes at the root": { files: { CODEOWNERS: "* @a" }, expect: "pass", data: { path: "CODEOWNERS" } },
  "passes under docs": { files: { "docs/CODEOWNERS": "* @a" }, expect: "pass", data: { path: "docs/CODEOWNERS" } },
  ".github wins when several exist": {
    files: { CODEOWNERS: "* @a", ".github/CODEOWNERS": "* @b", "docs/CODEOWNERS": "* @c" },
    expect: "pass",
    data: { path: ".github/CODEOWNERS" },
  },
  "a CODEOWNERS elsewhere does not count": { files: { "src/CODEOWNERS": "* @a" }, expect: "fail" },
  "fails when missing": { fixture: "fixtures/empty", expect: "fail", message: /^No CODEOWNERS file found/ },
});
