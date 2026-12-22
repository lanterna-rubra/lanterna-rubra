import { z } from "zod";

import { recipeDocument } from "./schema.ts";

export { describeCheck, evaluateCheck } from "./check.ts";
export {
  compileRecipe,
  DeclarativeError,
  type DeclarativeIssue,
  formatIssue,
  parseRecipeDocument,
  referencedTemplates,
} from "./compile.ts";
export {
  type Configuration,
  ConfigurationError,
  type ConfigurationIssue,
  configurationDocument,
  storedConfiguration,
  storedConfigurationOrNone,
  configurationJsonSchema,
  cronProblem,
  DEFAULT_SESSION,
  isValidCron,
  LOGIN,
  parseConfiguration,
} from "./config.ts";
export { appendLine, applyFixSteps, setJsonPath, setYamlPath } from "./fix.ts";
export {
  type ExemptionDocument,
  exemptionDocument,
  exemptionJsonSchema,
  type Governance,
  type GovernanceCode,
  type GovernanceIssue,
  type GovernanceRules,
  loadGovernance,
  parseExemptions,
  parsePolicies,
  type PolicyDocument,
  policyDocument,
  policyJsonSchema,
  validateGovernance,
} from "./governance.ts";
export { deepEqual, getAtPath, parseDocumentPath } from "./paths.ts";
export { API_VERSION, CHECK_KEYS, type CheckNode, FIX_KEYS, type FixStep, type RecipeDocument } from "./schema.ts";

/** JSON Schema of a recipe document, for editor validation and completion. */
export function recipeJsonSchema(): Record<string, unknown> {
  return {
    $id: "https://lanterna-rubra/schemas/recipe.schema.json",
    title: "Lanterna Rubra declarative recipe",
    ...z.toJSONSchema(recipeDocument, { unrepresentable: "any" }),
  };
}
