import type { CheckContext, Recipe } from "./types.ts";

/** A recipe id as its definition writes it, and a namespace: lowercase words and digits joined by dashes. */
export const ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** What stands between a namespace and an id. It is in neither, so a qualified id reads one way only. */
export const NAMESPACE_SEPARATOR = ".";

/**
 * A recipe as something else names it — a policy, an exemption, another recipe's `dependsOn`:
 * the id of one of the organization's own, `changelog-exists`, or a package's recipe by the
 * namespace of its package, `docs.changelog-exists`.
 */
export const RECIPE_REFERENCE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*(\.[a-z][a-z0-9]*(-[a-z0-9]+)*)?$/;

/** The id a package's recipe has in a catalog: its package's namespace, then its own id. */
export function qualifiedId(namespace: string, id: string): string {
  return `${namespace}${NAMESPACE_SEPARATOR}${id}`;
}

/** The namespace of an id, when it has one, and the id as its recipe's definition writes it. */
export function splitRecipeId(id: string): { namespace?: string; local: string } {
  const at = id.indexOf(NAMESPACE_SEPARATOR);
  return at < 0 ? { local: id } : { namespace: id.slice(0, at), local: id.slice(at + 1) };
}

/**
 * The namespace a package's name gives its recipes: `@acme/recipes-node` gives `node`. The
 * scope and a leading `recipes-` say nothing about the subject and are left out. Undefined
 * when nothing of the name can be a namespace.
 */
export function packageNamespace(name: string): string | undefined {
  const subject = name.slice(name.startsWith("@") ? name.indexOf("/") + 1 : 0).replace(/^(lanterna-rubra-)?recipes-/, "");
  // Its words, joined by single dashes: no pattern here has to look for where a run of dashes ends.
  const words = subject
    .toLowerCase()
    .split(/[^a-z0-9]/)
    .filter((word) => word !== "");
  // A namespace begins with a letter: `3d-models` is `d-models`.
  const namespace = words.join("-").replace(/^[^a-z]+/, "");
  return ID_PATTERN.test(namespace) ? namespace : undefined;
}

/**
 * A package's recipe as a catalog holds it: its id and what it depends on are qualified by the
 * package's namespace, and inside the recipe nothing changes — its code and its `dependsOn`
 * go on naming the recipes of its own package by their own ids. A name that is qualified
 * already is another package's recipe, and is left as written.
 */
export function qualifyRecipe(recipe: Recipe, namespace: string): Recipe {
  const within = (name: string): string => (name.includes(NAMESPACE_SEPARATOR) ? name : qualifiedId(namespace, name));
  const inside = <C extends Pick<CheckContext<unknown>, "dep">>(ctx: C): C => ({ ...ctx, dep: (id: string) => ctx.dep(within(id)) });
  const { appliesTo, fix } = recipe;
  return {
    ...recipe,
    id: within(recipe.id),
    dependsOn: recipe.dependsOn.map(within),
    ...(typeof appliesTo === "function" ? { appliesTo: (ctx: CheckContext<unknown>) => appliesTo(inside(ctx)) } : {}),
    check: (ctx) => recipe.check(inside(ctx)),
    ...(fix === undefined ? {} : { fix: (ctx, result) => fix.call(recipe, inside(ctx), result) }),
  };
}
