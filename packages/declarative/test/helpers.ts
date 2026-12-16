import {
  evaluateRepository,
  type FixResult,
  generateFix,
  mapTemplates,
  MemoryContent,
  type RecipeOutcome,
  type RepoInfo,
} from "@lanterna-rubra/core";

import { compileRecipe } from "../src/index.ts";

export const repo: RepoInfo = { name: "demo", fullName: "acme/demo", provider: "local", topics: [], languages: [], attributes: {} };

/** Wrap a `spec:` body (indented two spaces) in a complete recipe document. */
export const doc = (spec: string, id = "sample") => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ${id}
  version: 1.0.0
  title: Sample recipe
  severity: medium
spec:
${spec}`;

export const checkDoc = (check: string) => doc(`  check:\n${check.replace(/^/gm, "    ")}`);

export async function evaluate(text: string, files: Record<string, string>, params?: unknown): Promise<RecipeOutcome> {
  const recipe = compileRecipe(text, "sample.yml");
  const report = await evaluateRepository({
    recipes: [recipe],
    content: new MemoryContent(files),
    repo,
    params: params === undefined ? undefined : { [recipe.id]: params },
  });
  return report.outcomes[0] as RecipeOutcome;
}

export async function fix(text: string, files: Record<string, string>, templates: Record<string, string> = {}): Promise<FixResult> {
  const recipe = compileRecipe(text, "sample.yml");
  return generateFix({
    recipes: [recipe],
    recipeId: recipe.id,
    content: new MemoryContent(files),
    repo,
    templates: mapTemplates(templates),
  });
}

export async function fixedFiles(text: string, files: Record<string, string>, templates: Record<string, string> = {}) {
  const result = await fix(text, files, templates);
  if (result.status !== "fixed") throw new Error(`expected a fix, got ${result.status}: ${"reason" in result ? result.reason : ""}`);
  return Object.fromEntries(result.changes);
}
