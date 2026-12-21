/**
 * The package of recipes the tests run with, the way a control repo has one: a dependency that
 * is installed and named. The server has no recipes of its own, so a test that wants recipes
 * that read settings, the organization or the clock names this package as an installation
 * names a package of the community library.
 */
import { mkdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";

import { standardRecipes } from "@lanterna-rubra/standard-catalog";

export const TEST_RECIPES = "@lanterna-rubra/standard-catalog";
const TEST_RECIPES_DIR = resolve(import.meta.dir, "../../standard-catalog");

/** The namespace its name gives its recipes, and one of them as a catalog names it. */
export const TEST_NAMESPACE = "standard-catalog";
export const testId = (id: string): string => `${TEST_NAMESPACE}.${id}`;

/** The ids of the package's recipes, as a catalog has them. */
export const TEST_RECIPE_IDS: readonly string[] = standardRecipes.map((recipe) => testId(recipe.id));

/** What `lanterna-rubra.yml` says to name the package. */
export const NAMES_TEST_RECIPES = `catalog:\n  packages:\n    - "${TEST_RECIPES}"\n`;

/** The `package.json` of a control repo that depends on the package. */
export const DEPENDS_ON_TEST_RECIPES = `${JSON.stringify({ name: "control", private: true, dependencies: { [TEST_RECIPES]: "*" } })}\n`;

/**
 * A policy that enforces every recipe of the package, and `own`, on every repository: a
 * package's recipe applies only where a policy names it.
 */
export function appliesTestRecipes(own: readonly string[] = []): string {
  return `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: test-recipes\n  priority: 0\nspec:\n  recipes:\n${[
    ...TEST_RECIPE_IDS,
    ...own,
  ]
    .map((id) => `    - { id: ${id}, enforcement: enforced }\n`)
    .join("")}`;
}

/** What an install puts in a control repo that is a directory: the package, where it is looked for. */
export async function installTestRecipes(root: string): Promise<void> {
  await mkdir(join(root, "node_modules", "@lanterna-rubra"), { recursive: true });
  await symlink(TEST_RECIPES_DIR, join(root, "node_modules", "@lanterna-rubra", "standard-catalog"), "dir");
}
