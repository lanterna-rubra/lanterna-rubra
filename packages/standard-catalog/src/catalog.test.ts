import { expect, test } from "bun:test";

import { evaluateRepository, MemoryContent, validateCatalog } from "@lanterna-rubra/core";

import { standardRecipes, standardTemplates } from "./index.ts";

test("the standard catalog is structurally valid", () => {
  const issues = validateCatalog(
    standardRecipes.map((recipe) => ({ recipe, kind: "standard" as const, origin: "standard" as const, digest: "" })),
  );
  expect(issues).toEqual([]);
  expect(standardRecipes.map((recipe) => recipe.id)).toEqual([
    "ci-workflow-exists",
    "codeowners-exists",
    "codeowners-members-valid",
    "codeowners-syntax-valid",
    "default-branch-name",
    "default-branch-protected",
    "default-branch-requires-review",
    "gitignore-exists",
    "license-exists",
    "no-large-binaries",
    "readme-exists",
    "recently-active",
    "repo-has-description",
    "security-policy-exists",
  ]);
});

test("every recipe explains itself well enough to act on", () => {
  for (const recipe of standardRecipes) {
    expect(recipe.title.length, recipe.id).toBeGreaterThan(10);
    expect(recipe.description.length, recipe.id).toBeGreaterThan(60);
    expect(recipe.category, recipe.id).toBeDefined();
  }
});

test("every template a standard fix uses is shipped", () => {
  expect(Object.keys(standardTemplates).sort()).toEqual(["gitignore.hbs", "readme.md.hbs"]);
});

test("an empty repository fails or blocks on everything that applies, and errors on nothing", async () => {
  const report = await evaluateRepository({
    recipes: standardRecipes,
    content: new MemoryContent({}),
    repo: { name: "empty", fullName: "empty", provider: "local", topics: [], languages: [], attributes: {} },
  });
  expect(Object.fromEntries(report.outcomes.map((o) => [o.recipeId, o.status]))).toEqual({
    "ci-workflow-exists": "fail",
    "codeowners-exists": "fail",
    "codeowners-syntax-valid": "blocked",
    "gitignore-exists": "fail",
    "license-exists": "fail",
    "no-large-binaries": "pass",
    "readme-exists": "fail",
    "security-policy-exists": "fail",
  });
  // These need the organization directory or repository settings, which a bare evaluation does not have.
  expect(report.skipped.map((s) => s.recipeId)).toEqual([
    "codeowners-members-valid",
    "default-branch-name",
    "default-branch-protected",
    "default-branch-requires-review",
    "recently-active",
    "repo-has-description",
  ]);
});

test("recipes that read only settings do not ask for repository content", () => {
  const settingsOnly = standardRecipes.filter((recipe) => !recipe.inputs.includes("content")).map((recipe) => recipe.id);
  expect(settingsOnly).toEqual([
    "default-branch-name",
    "default-branch-protected",
    "default-branch-requires-review",
    "recently-active",
    "repo-has-description",
  ]);
});
