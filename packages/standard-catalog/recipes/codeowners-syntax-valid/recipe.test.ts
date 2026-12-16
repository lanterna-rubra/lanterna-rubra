import { testRecipe } from "@lanterna-rubra/sdk/testing";

import codeownersExists from "../codeowners-exists/recipe.ts";
import recipe from "./recipe.ts";

testRecipe(
  recipe,
  {
    "passes for a well-formed file": {
      files: { ".github/CODEOWNERS": "# owners\n*        @acme/platform\n/docs/   docs@example.com  # writers\n*.gen.ts\n" },
      expect: "pass",
    },
    "fails on malformed lines, with their line numbers": {
      files: { CODEOWNERS: "* @acme/platform\n/api/ alice\n@bob\n" },
      expect: "fail",
      message: "CODEOWNERS has 2 malformed lines; the first is line 2: invalid owner alice: expected @user, @org/team or an e-mail address",
      evidence: [
        { path: "CODEOWNERS", line: 2 },
        { path: "CODEOWNERS", line: 3 },
      ],
    },
    "fails when nothing is assigned an owner": {
      files: { CODEOWNERS: "# TODO\n*.md\n" },
      expect: "fail",
      message: /does not assign an owner to anything/,
    },
    "is blocked when there is no CODEOWNERS file": { files: { "README.md": "x" }, expect: "blocked" },
  },
  { with: [codeownersExists] },
);
