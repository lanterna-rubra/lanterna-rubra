/**
 * The standard catalog: recipes that ship with Lanterna Rubra.
 *
 * The package is laid out like an organization's control repo — `recipes/` and `templates/` — so
 * that every recipe here doubles as an example. This module gathers them into one list: every
 * file of those two directories that is a recipe or a template, found when the module is
 * compiled, so that a file added there is in the catalog and one that is listed nowhere cannot
 * be forgotten. YAML recipes and templates come as text; all of it is embedded in a compiled
 * executable.
 */
import { compileRecipe } from "@lanterna-rubra/declarative";
import type { Recipe } from "@lanterna-rubra/sdk";

/** What was found, by file name in place of path. */
function byFileName<T>(found: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(found).map(([path, value]) => [path.slice(path.lastIndexOf("/") + 1), value]));
}

/** Declarative standard recipes as written, by file name. Their text is what their digest is computed from. */
export const standardDocuments: Readonly<Record<string, string>> = byFileName(
  import.meta.glob<string>("../recipes/*.yml", { eager: true, import: "default", query: "?raw" }),
);

/** The standard recipes that are programs: one directory each, with a `recipe.ts`. */
const programs = import.meta.glob<Recipe>("../recipes/*/recipe.ts", { eager: true, import: "default" });

export const standardRecipes: readonly Recipe[] = [
  ...Object.entries(standardDocuments).map(([file, text]) => compileRecipe(text, `standard-catalog/recipes/${file}`)),
  ...Object.values(programs),
].sort((a, b) => a.id.localeCompare(b.id));

/** Templates used by standard fixes. An organization overrides one by shipping a template of the same name. */
export const standardTemplates: Readonly<Record<string, string>> = byFileName(
  import.meta.glob<string>("../templates/*.hbs", { eager: true, import: "default", query: "?raw" }),
);
