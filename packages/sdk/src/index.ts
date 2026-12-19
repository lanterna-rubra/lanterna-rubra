/**
 * The Lanterna Rubra recipe SDK.
 *
 *   import { defineRecipe, pass, fail } from "@lanterna-rubra/sdk";
 *
 * Everything here is what a recipe needs at run time and nothing more: it is bundled into every
 * code recipe. Test helpers live in `@lanterna-rubra/sdk/testing`, parsers in
 * `@lanterna-rubra/sdk/parsers`.
 */

export type {
  AppliesTo,
  AppliesToSpec,
  AttributeValue,
  BranchSettings,
  ChangesApi,
  CheckContext,
  CheckResult,
  ClockApi,
  DependencyResult,
  Evidence,
  FailResult,
  FileEntry,
  FilesApi,
  FixContext,
  FixDescription,
  HttpApi,
  HttpRequestInit,
  HttpResponse,
  InferParams,
  InputKind,
  LogApi,
  NormalizedSettings,
  OrgApi,
  ParamsSchema,
  PassResult,
  ProviderId,
  Recipe,
  RecipeDefinition,
  RecipeManifest,
  RepoInfo,
  SecretsApi,
  SettingsApi,
  Severity,
  Status,
  Team,
  TemplatesApi,
} from "@lanterna-rubra/core/model";
export { defineRecipe, fail, isRecipe, pass, RecipeDefinitionError } from "@lanterna-rubra/core/model";
/** Zod, re-exported so that recipes declare parameters without a second dependency. */
export { z } from "zod";
