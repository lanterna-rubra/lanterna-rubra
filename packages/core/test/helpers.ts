import { defineRecipe, pass, type Recipe, type RecipeDefinition, type RepoInfo } from "../src/index.ts";

export const repo: RepoInfo = {
  name: "demo",
  fullName: "acme/demo",
  provider: "local",
  topics: ["service"],
  languages: ["typescript"],
  attributes: { tier: "1" },
};

/** A minimal valid recipe; override what the test is about. */
export function recipe(id: string, overrides: Partial<RecipeDefinition> = {}): Recipe {
  return defineRecipe({
    id,
    version: "1.0.0",
    title: `Recipe ${id}`,
    description: `Test recipe ${id}`,
    severity: "medium",
    check: () => pass(),
    ...overrides,
  } as RecipeDefinition);
}
