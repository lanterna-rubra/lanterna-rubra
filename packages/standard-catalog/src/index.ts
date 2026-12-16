/**
 * The standard catalog: recipes that ship with Lanterna Rubra.
 *
 * The package is laid out like an organization's control repo — `recipes/` and `templates/` — so
 * that every recipe here doubles as an example. This module gathers them into one list; YAML
 * recipes and templates are imported as text so that they are embedded in a compiled executable.
 */
import { compileRecipe } from "@lanterna-rubra/declarative";
import type { Recipe } from "@lanterna-rubra/sdk";

import ciWorkflowExists from "../recipes/ci-workflow-exists.yml" with { type: "text" };
import codeownersExists from "../recipes/codeowners-exists/recipe.ts";
import codeownersMembersValid from "../recipes/codeowners-members-valid/recipe.ts";
import codeownersSyntaxValid from "../recipes/codeowners-syntax-valid/recipe.ts";
import defaultBranchName from "../recipes/default-branch-name.yml" with { type: "text" };
import defaultBranchProtected from "../recipes/default-branch-protected.yml" with { type: "text" };
import defaultBranchRequiresReview from "../recipes/default-branch-requires-review.yml" with { type: "text" };
import gitignoreExists from "../recipes/gitignore-exists.yml" with { type: "text" };
import licenseExists from "../recipes/license-exists.yml" with { type: "text" };
import noLargeBinaries from "../recipes/no-large-binaries/recipe.ts";
import readmeExists from "../recipes/readme-exists.yml" with { type: "text" };
import recentlyActive from "../recipes/recently-active/recipe.ts";
import repoHasDescription from "../recipes/repo-has-description.yml" with { type: "text" };
import securityPolicyExists from "../recipes/security-policy-exists.yml" with { type: "text" };
import gitignoreTemplate from "../templates/gitignore.hbs" with { type: "text" };
import readmeTemplate from "../templates/readme.md.hbs" with { type: "text" };

/** Declarative standard recipes as written, by file name. Their text is what their digest is computed from. */
export const standardDocuments: Readonly<Record<string, string>> = {
  "ci-workflow-exists.yml": ciWorkflowExists,
  "default-branch-name.yml": defaultBranchName,
  "default-branch-protected.yml": defaultBranchProtected,
  "default-branch-requires-review.yml": defaultBranchRequiresReview,
  "repo-has-description.yml": repoHasDescription,
  "gitignore-exists.yml": gitignoreExists,
  "license-exists.yml": licenseExists,
  "readme-exists.yml": readmeExists,
  "security-policy-exists.yml": securityPolicyExists,
};

export const standardRecipes: readonly Recipe[] = [
  ...Object.entries(standardDocuments).map(([file, text]) => compileRecipe(text, `standard-catalog/recipes/${file}`)),
  codeownersExists,
  codeownersSyntaxValid,
  codeownersMembersValid,
  noLargeBinaries,
  recentlyActive,
].sort((a, b) => a.id.localeCompare(b.id));

/** Templates used by standard fixes. An organization overrides one by shipping a template of the same name. */
export const standardTemplates: Readonly<Record<string, string>> = {
  "gitignore.hbs": gitignoreTemplate,
  "readme.md.hbs": readmeTemplate,
};
