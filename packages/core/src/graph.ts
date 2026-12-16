import { EngineError } from "./errors.ts";
import type { Recipe } from "./model/index.ts";

export class CatalogError extends EngineError {
  constructor(message: string) {
    super("CatalogError", message);
  }
}

/** A dependency cycle as a readable path (`a → b → a`), or undefined when there is none. */
export function findCycle(recipes: readonly Recipe[]): string[] | undefined {
  const byId = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];

  const visit = (id: string): string[] | undefined => {
    if (state.get(id) === "done") return undefined;
    if (state.get(id) === "visiting") return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, "visiting");
    stack.push(id);
    for (const dep of [...(byId.get(id)?.dependsOn ?? [])].sort()) {
      if (!byId.has(dep)) continue;
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, "done");
    return undefined;
  };

  for (const id of [...byId.keys()].sort()) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return undefined;
}

/**
 * Recipes ordered so that every recipe comes after its dependencies. Deterministic: ties are
 * broken by recipe id. `external` names dependencies that are satisfied from outside the list.
 */
export function topologicalOrder(recipes: readonly Recipe[], external: ReadonlySet<string> = new Set()): Recipe[] {
  const byId = new Map<string, Recipe>();
  for (const recipe of recipes) {
    if (byId.has(recipe.id)) throw new CatalogError(`Duplicate recipe id "${recipe.id}"`);
    byId.set(recipe.id, recipe);
  }
  for (const recipe of recipes) {
    for (const dep of recipe.dependsOn) {
      if (!byId.has(dep) && !external.has(dep)) {
        throw new CatalogError(`Recipe "${recipe.id}" depends on unknown recipe "${dep}"`);
      }
    }
  }
  const cycle = findCycle(recipes);
  if (cycle) throw new CatalogError(`Dependency cycle: ${cycle.join(" → ")}`);

  const ordered: Recipe[] = [];
  const placed = new Set<string>();
  const remaining = [...byId.keys()].sort();
  while (ordered.length < byId.size) {
    for (const id of remaining) {
      if (placed.has(id)) continue;
      const recipe = byId.get(id) as Recipe;
      if (recipe.dependsOn.every((dep) => placed.has(dep) || !byId.has(dep))) {
        ordered.push(recipe);
        placed.add(id);
      }
    }
  }
  return ordered;
}

/** The given recipes plus everything they depend on, transitively. */
export function dependencyClosure(recipes: readonly Recipe[], ids: readonly string[]): Set<string> {
  const byId = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const closure = new Set<string>();
  const visit = (id: string) => {
    if (closure.has(id)) return;
    const recipe = byId.get(id);
    if (!recipe) return;
    closure.add(id);
    for (const dep of recipe.dependsOn) visit(dep);
  };
  for (const id of ids) visit(id);
  return closure;
}
