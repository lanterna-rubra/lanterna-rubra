import { PROVIDER_IDS } from "@lanterna-rubra/core/model";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { API_VERSION } from "./schema.ts";

const connection = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/, "must be lowercase letters, digits and dashes")
    .describe("Name of the connection. Never reused for a different organization."),
  provider: z.enum(PROVIDER_IDS),
  organization: z.string().min(1).describe("The organization (or user) whose repositories are evaluated."),
  apiUrl: z.url().optional().describe("API base URL. Set for GitHub Enterprise Server; defaults to https://api.github.com."),
});

const schedule = z.strictObject({
  cron: z.string().min(1).default("0 1 * * *").describe("Five-field cron expression for the nightly run."),
  timezone: z.string().min(1).default("UTC").describe("IANA time zone the cron expression is read in."),
  fullRunEveryDays: z
    .number()
    .int()
    .min(0)
    .default(7)
    .describe("A scheduled run ignores fingerprints when the last full run is at least this old. 0 turns scheduled full runs off."),
});

const scope = z.strictObject({
  exclude: z
    .strictObject({
      archived: z.boolean().default(true),
      disabled: z.boolean().default(true),
      empty: z.boolean().default(true),
      forks: z.boolean().default(true),
    })
    .prefault({}),
});

const execution = z.strictObject({
  isolation: z
    .enum(["process", "sandbox"])
    .optional()
    .describe('The least isolation recipe code may run at. With "sandbox", a worker started at the "process" level refuses every job.'),
  recipeTimeoutSeconds: z.number().int().min(1).max(3600).default(60),
  jobTimeoutSeconds: z.number().int().min(1).max(86_400).default(600),
  memoryLimitMb: z.number().int().min(64).default(1024).describe("Memory a sandbox process may use before it is stopped."),
  maxArchiveMb: z.number().int().min(1).default(4096).describe("Largest repository, uncompressed, that is downloaded."),
  maxAttempts: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(3)
    .describe("How often a job is tried before its repository is given up for the run."),
});

const scoring = z.strictObject({
  weights: z
    .strictObject({
      critical: z.number().min(0).default(10),
      high: z.number().min(0).default(5),
      medium: z.number().min(0).default(2),
      low: z.number().min(0).default(1),
    })
    .prefault({})
    .describe("What a recipe weighs in the score, by its severity. A policy can give a recipe its own weight."),
  grades: z
    .strictObject({
      A: z.number().min(0).max(100).default(90),
      B: z.number().min(0).max(100).default(75),
      C: z.number().min(0).max(100).default(60),
      D: z.number().min(0).max(100).default(40),
    })
    .prefault({})
    .describe("The lowest score of each grade. Anything below D is an F."),
  criticalCap: z
    .enum(["A", "B", "C", "D", "F", "none"])
    .default("C")
    .describe('The best grade of a repository that fails a critical recipe. "none" turns the cap off.'),
});

export const configurationDocument = z.strictObject({
  apiVersion: z.literal(API_VERSION),
  kind: z.literal("Config"),
  connections: z.array(connection).default([]),
  schedule: schedule.prefault({}),
  scope: scope.prefault({}),
  catalog: z.strictObject({ standard: z.boolean().default(true).describe("Whether the standard catalog is evaluated.") }).prefault({}),
  execution: execution.prefault({}),
  retention: z.strictObject({ evaluationDays: z.number().int().min(1).default(90) }).prefault({}),
  scoring: scoring.prefault({}),
  exemptions: z
    .strictObject({
      maxDays: z
        .number()
        .int()
        .min(1)
        .default(180)
        .describe("The longest an exemption may still have to run. Permanent ones are not limited."),
    })
    .prefault({}),
  rollups: z
    .strictObject({
      dimensions: z
        .array(z.string().min(1))
        .default([])
        .describe("Attributes that scores are also rolled up by, next to connection, organization and visibility."),
    })
    .prefault({}),
  circuitBreaker: z
    .strictObject({
      errorRatio: z
        .number()
        .min(0)
        .max(1)
        .default(0.2)
        .describe("A recipe erroring on more than this share of its evaluations in a run is suspended."),
      minSample: z.number().int().min(1).default(20),
    })
    .prefault({}),
});

export type Configuration = z.infer<typeof configurationDocument>;

export interface ConfigurationIssue {
  path: string;
  message: string;
}

export class ConfigurationError extends Error {
  override readonly name = "ConfigurationError";
  constructor(
    readonly file: string,
    readonly issues: ConfigurationIssue[],
  ) {
    super(issues.map((issue) => `${file}${issue.path ? ` ${issue.path}` : ""}: ${issue.message}`).join("\n"));
  }
}

function formatPath(path: ReadonlyArray<PropertyKey>): string {
  return path.reduce<string>(
    (out, segment) => (typeof segment === "number" ? `${out}[${segment}]` : out === "" ? String(segment) : `${out}.${String(segment)}`),
    "",
  );
}

/** Parse and validate `lanterna-rubra.yml`. Throws `ConfigurationError` listing every problem. */
export function parseConfiguration(text: string, file = "lanterna-rubra.yml"): Configuration {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new ConfigurationError(file, [{ path: "", message: `not valid YAML: ${(error as Error).message.split("\n")[0]}` }]);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigurationError(file, [{ path: "", message: "must be a mapping" }]);
  }
  const parsed = configurationDocument.safeParse(raw);
  const issues: ConfigurationIssue[] = [];
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      if (issue.code === "unrecognized_keys") {
        for (const key of (issue as z.core.$ZodIssueUnrecognizedKeys).keys)
          issues.push({ path: formatPath([...issue.path, key]), message: "unknown field" });
      } else {
        issues.push({ path: formatPath(issue.path), message: issue.message.replace(/^Invalid (input|option): /, "") });
      }
    }
    throw new ConfigurationError(file, issues);
  }
  const ids = new Set<string>();
  parsed.data.connections.forEach((item, index) => {
    if (ids.has(item.id)) issues.push({ path: `connections[${index}].id`, message: `connection "${item.id}" is defined twice` });
    ids.add(item.id);
  });
  if (!isValidTimeZone(parsed.data.schedule.timezone)) {
    issues.push({ path: "schedule.timezone", message: `"${parsed.data.schedule.timezone}" is not a known time zone` });
  }
  const { A, B, C, D } = parsed.data.scoring.grades;
  if (!(A > B && B > C && C > D && D > 0)) {
    issues.push({ path: "scoring.grades", message: "must descend from A to D, each above 0" });
  }
  if (!isValidCron(parsed.data.schedule.cron)) {
    issues.push({ path: "schedule.cron", message: `"${parsed.data.schedule.cron}" is not a five-field cron expression` });
  }
  if (issues.length > 0) throw new ConfigurationError(file, issues);
  return parsed.data;
}

function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const CRON_FIELD = /^(\*|\d+(-\d+)?)(\/\d+)?(,(\*|\d+(-\d+)?)(\/\d+)?)*$/;

/** Shape only: five fields of numbers, ranges, lists and steps. The scheduler does the real parsing. */
export function isValidCron(expression: string): boolean {
  const fields = expression.trim().split(/\s+/);
  return fields.length === 5 && fields.every((field) => CRON_FIELD.test(field));
}

/** JSON Schema of `lanterna-rubra.yml`, for editor validation and completion. */
export function configurationJsonSchema(): Record<string, unknown> {
  return {
    $id: "https://lanterna-rubra/schemas/config.schema.json",
    title: "Lanterna Rubra configuration",
    ...z.toJSONSchema(configurationDocument, { unrepresentable: "any", io: "input" }),
  };
}
