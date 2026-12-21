import { ID_PATTERN, INPUT_KINDS, PROVIDER_IDS, RECIPE_REFERENCE, SEVERITIES } from "@lanterna-rubra/core/model";
import { z } from "zod";

export const API_VERSION = "lanterna-rubra/v1";

const scalar = z.union([z.string(), z.number(), z.boolean()]);
const anyValue = z.unknown().refine((value) => value !== undefined, "a value is required");

const fileMatch = z
  .strictObject({
    path: z.string().min(1).describe("File to read."),
    pattern: z.string().min(1).describe("Regular expression."),
    flags: z.string().optional().describe('Regular expression flags. Default "m".'),
  })
  .describe("A regular expression tested against a file's content.");

/** A number, or a `{{params.x}}` reference that resolves to one. */
const numberOrReference = z.union([z.number(), z.string().regex(/^\{\{\s*[A-Za-z_][\w.]*\s*\}\}$/, "must be a number or a {{reference}}")]);

const OPERATORS = ["exists", "equals", "matches", "oneOf", "gt", "gte", "lt", "lte"] as const;

const operatorShape = {
  exists: z.boolean().optional().describe("Whether a value must be present at the path."),
  equals: z.unknown().optional().describe("The value must equal this."),
  matches: z.string().optional().describe("The value must be a string matching this regular expression."),
  oneOf: z.array(z.unknown()).min(1).optional().describe("The value must equal one of these."),
  gt: numberOrReference.optional(),
  gte: numberOrReference.optional(),
  lt: numberOrReference.optional(),
  lte: numberOrReference.optional(),
};
const needsOperator = [
  (value: Record<string, unknown>) => OPERATORS.some((operator) => value[operator] !== undefined),
  { message: `needs at least one of: ${OPERATORS.join(", ")}` },
] as const;

const pathAssertion = z
  .strictObject({
    file: z.string().min(1).describe("File to parse."),
    path: z.string().min(1).describe('Location in the document, e.g. "scripts.test" or "jobs.build.steps[0].uses".'),
    ...operatorShape,
  })
  .refine(...needsOperator)
  .describe("An assertion about a value inside a structured file.");

const settingAssertion = z
  .strictObject({
    path: z.string().min(1).describe('Location in the repository settings, e.g. "defaultBranch.protected" or "visibility".'),
    ...operatorShape,
  })
  .refine(...needsOperator)
  .describe("An assertion about a repository setting. Adds the `settings` input to the recipe.");

export const CHECK_KEYS = [
  "fileExists",
  "fileAbsent",
  "fileMatches",
  "fileNotMatches",
  "jsonPath",
  "yamlPath",
  "tomlPath",
  "setting",
  "allOf",
  "anyOf",
  "not",
] as const;
export type CheckKey = (typeof CHECK_KEYS)[number];

export interface CheckNode {
  fileExists?: string;
  fileAbsent?: string;
  fileMatches?: z.infer<typeof fileMatch>;
  fileNotMatches?: z.infer<typeof fileMatch>;
  jsonPath?: z.infer<typeof pathAssertion>;
  yamlPath?: z.infer<typeof pathAssertion>;
  tomlPath?: z.infer<typeof pathAssertion>;
  setting?: z.infer<typeof settingAssertion>;
  allOf?: CheckNode[];
  anyOf?: CheckNode[];
  not?: CheckNode;
  message?: string;
}

function exactlyOne(keys: readonly string[], what: string, combine: string) {
  return (value: Record<string, unknown>, ctx: z.RefinementCtx) => {
    const present = keys.filter((key) => value[key] !== undefined);
    if (present.length !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          present.length === 0
            ? `needs exactly one ${what}: ${keys.join(", ")}`
            : `has ${present.length} ${what}s (${present.join(", ")}); ${combine}`,
      });
    }
  };
}

export const checkNode: z.ZodType<CheckNode> = z.lazy(() =>
  z
    .strictObject({
      fileExists: z.string().min(1).optional().describe("A path or glob that must match at least one file."),
      fileAbsent: z.string().min(1).optional().describe("A path or glob that must match no file."),
      fileMatches: fileMatch.optional(),
      fileNotMatches: fileMatch.optional(),
      jsonPath: pathAssertion.optional(),
      yamlPath: pathAssertion.optional(),
      tomlPath: pathAssertion.optional(),
      setting: settingAssertion.optional(),
      allOf: z.array(checkNode).min(1).optional().describe("Every check must hold."),
      anyOf: z.array(checkNode).min(1).optional().describe("At least one check must hold."),
      not: checkNode.optional().describe("The check must not hold."),
      message: z.string().min(1).optional().describe("Replaces the generated failure message of this check."),
    })
    .superRefine(exactlyOne(CHECK_KEYS, "check", "use allOf or anyOf to combine them")),
);

export const FIX_KEYS = ["createFile", "deleteFile", "setJsonPath", "setYamlPath", "appendLine", "replaceRegex"] as const;
export type FixKey = (typeof FIX_KEYS)[number];

const setPath = z.strictObject({
  file: z.string().min(1),
  path: z.string().min(1),
  value: anyValue,
});

const fixStepShape = {
  createFile: z
    .strictObject({
      path: z.string().min(1),
      template: z.string().min(1).optional().describe("Template under templates/, rendered with repo, params and vars."),
      content: z.string().optional().describe("Literal content. Use instead of template."),
      vars: z.record(z.string(), z.unknown()).optional(),
    })
    .refine((value) => (value.template === undefined) !== (value.content === undefined), {
      message: "needs exactly one of: template, content",
    })
    .optional()
    .describe("Create a file unless it already exists."),
  deleteFile: z
    .strictObject({ path: z.string().min(1) })
    .optional()
    .describe("Delete a file if it exists."),
  setJsonPath: setPath.optional().describe("Set a value in a JSON file, preserving its formatting."),
  setYamlPath: setPath.optional().describe("Set a value in a YAML file, preserving comments and order."),
  appendLine: z
    .strictObject({ file: z.string().min(1), line: z.string() })
    .optional()
    .describe("Append a line unless the file already contains it."),
  replaceRegex: z
    .strictObject({
      file: z.string().min(1),
      pattern: z.string().min(1),
      flags: z.string().optional().describe('Default "gm".'),
      replacement: z.string(),
    })
    .optional()
    .describe("Replace every match of a regular expression."),
};

const fixStep = z.strictObject(fixStepShape).superRefine(exactlyOne(FIX_KEYS, "fix step", "write them as separate steps"));
export type FixStep = z.infer<typeof fixStep>;

const fix = z
  .strictObject({
    title: z.string().min(1).optional().describe("Pull request title."),
    body: z.string().min(1).optional().describe("Pull request body."),
    steps: z.array(fixStep).min(1).optional().describe("Several fix steps, applied in order."),
    ...fixStepShape,
  })
  .superRefine((value, ctx) => {
    const inline = FIX_KEYS.filter((key) => value[key] !== undefined);
    if (value.steps !== undefined ? inline.length > 0 : inline.length !== 1) {
      ctx.addIssue({
        code: "custom",
        message: `needs either "steps" or exactly one of: ${FIX_KEYS.join(", ")}`,
      });
    }
  });

const param = z.strictObject({
  type: z.enum(["string", "number", "boolean"]),
  default: scalar,
  description: z.string().optional(),
});

const id = z.string().regex(ID_PATTERN, "must be kebab-case: lowercase letters, digits and dashes");
/** Another recipe, as `dependsOn` names it: one beside this one by its id, or a package's by its namespace. */
const reference = z
  .string()
  .regex(
    RECIPE_REFERENCE,
    "must be a recipe id: lowercase letters, digits and dashes, after its package's namespace and a dot if it is a package's",
  );

export const recipeDocument = z.strictObject({
  apiVersion: z.literal(API_VERSION),
  kind: z.literal("Recipe"),
  metadata: z.strictObject({
    id,
    version: z.string().min(1),
    title: z.string().min(1),
    description: z.string().min(1).optional().describe("Defaults to the title."),
    severity: z.enum(SEVERITIES),
    category: z.string().optional(),
    tags: z.array(z.string()).optional(),
    docsUrl: z.string().optional(),
  }),
  spec: z.strictObject({
    appliesTo: z
      .strictObject({
        attributes: z.record(z.string(), z.union([scalar, z.array(scalar)])).optional(),
        fileExists: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
      })
      .optional(),
    dependsOn: z.array(reference).optional(),
    inputs: z.array(z.enum(INPUT_KINDS)).min(1).optional(),
    providers: z.array(z.enum(PROVIDER_IDS)).min(1).optional(),
    network: z.array(z.string().min(1)).optional().describe("Hosts the recipe may call."),
    ttl: z
      .string()
      .regex(/^[1-9]\d*(s|m|h|d|w)$/, 'must be a duration such as "12h" or "7d"')
      .optional()
      .describe("How long a result that depends on the `external` input stays valid."),
    params: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), param).optional(),
    check: checkNode,
    failureMessage: z.string().min(1).optional().describe("Replaces the generated failure message."),
    fix: fix.optional(),
  }),
});

export type RecipeDocument = z.infer<typeof recipeDocument>;
