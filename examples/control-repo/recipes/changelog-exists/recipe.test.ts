import { testRecipe } from "@lanterna-rubra/sdk/testing";

// Each case is a repository state (a directory under fixtures/, or inline `files`)
// and the status the recipe must report for it.
testRecipe("recipe.yml", {
  "passes when the changelog exists": { fixture: "fixtures/passing", expect: "pass" },
  "fails when it is missing, and the fix adds it": {
    fixture: "fixtures/failing",
    expect: "fail",
    message: "No CHANGELOG.md found at the repository root.",
    fix: { files: { "CHANGELOG.md": /^# Changelog/ } },
  },
});
