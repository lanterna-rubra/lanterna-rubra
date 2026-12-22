import { PACKAGE_NAME } from "@lanterna-rubra/core";
import { ID_PATTERN, PROVIDER_IDS } from "@lanterna-rubra/core/model";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { API_VERSION } from "./schema.ts";

/** A login at a provider that people sign in through. */
export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

const connection = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/, "must be lowercase letters, digits and dashes")
    .describe("Name of the connection. Never reused for a different organization."),
  provider: z.enum(PROVIDER_IDS),
  organization: z.string().min(1).describe("The organization (or user) whose repositories are evaluated."),
  project: z
    .string()
    .min(1)
    .optional()
    .describe("Azure DevOps: the project of the organization whose repositories are evaluated. Required there; GitHub has none."),
  apiUrl: z
    .url()
    .optional()
    .describe("API base URL. Set for GitHub Enterprise Server; defaults to https://api.github.com. Azure DevOps takes none."),
  mode: z
    .enum(["read-only", "read-write"])
    .default("read-only")
    .describe(
      'Whether the engine may open pull requests in this organization. "read-write" takes effect only when the provider grants the permissions as well.',
    ),
  allowWorkflows: z
    .boolean()
    .default(false)
    .describe(
      "GitHub: whether a fix may change a workflow file (.github/workflows/). Needs the provider's permission for it as well. Azure DevOps has no such permission, and takes no such setting.",
    ),
  pacePerMinute: z
    .number()
    .int()
    .min(0)
    .max(100_000)
    .optional()
    .describe(
      "The pace at which this connection's repositories are downloaded, in the provider's unit: rate-limit points a minute at GitHub (700 when not set), requests a minute at Azure DevOps (600). 0 turns pacing off.",
    ),
});

const remediation = z.strictObject({
  paused: z.boolean().default(false).describe("Stops every request that writes to a repository, whatever else is configured."),
  dryRun: z.boolean().default(false).describe("Fixes are generated, verified and stored for inspection; nothing is delivered."),
  maxOpenPerRepository: z.number().int().min(1).default(3).describe("Open pull requests of the engine a repository may have at a time."),
  maxNewPerRun: z.number().int().min(0).default(50).describe("New pull requests one run may open, across everything."),
  maxNewPerRecipePerRun: z.number().int().min(0).default(20).describe("New pull requests one run may open for one recipe."),
  declineCooldownDays: z
    .number()
    .int()
    .min(0)
    .default(30)
    .describe("After a pull request was closed without merging, how long before another is opened by itself for the same recipe there."),
  declineThreshold: z
    .number()
    .min(0)
    .max(1)
    .default(0.3)
    .describe(
      "Auto mode is suspended for a recipe when more than this share of its decided pull requests of the last 30 days were declined.",
    ),
  declineMinSample: z
    .number()
    .int()
    .min(1)
    .default(10)
    .describe("How many pull requests must have been decided before the threshold counts."),
  maxFiles: z.number().int().min(1).default(100).describe("The most files one fix may change."),
  maxChangeSetMb: z.number().min(0.001).default(1).describe("The most content one fix may write, in megabytes."),
  forbiddenPaths: z.array(z.string().min(1)).default([]).describe("Globs of paths no fix may touch."),
  titlePrefix: z.string().max(60).default("[lanterna-rubra]").describe("What the title of every pull request begins with."),
  exemptionHelp: z
    .string()
    .max(2000)
    .default("")
    .describe("How to ask for an exemption in this organization. Markdown; added to every pull request when it is not empty."),
  labels: z.boolean().default(true).describe("Whether pull requests are labelled, with labels that already exist in the repository."),
  requestsPerMinute: z
    .number()
    .int()
    .min(5)
    .max(1_000_000)
    .optional()
    .describe(
      "The most requests that create content (a commit, a branch, a pull request, a comment) on one connection in a minute. 60 when not set: GitHub refuses more than 80.",
    ),
  requestsPerHour: z
    .number()
    .int()
    .min(5)
    .max(1_000_000)
    .optional()
    .describe("The same, in an hour. 400 when not set: GitHub refuses more than 500."),
});

/** The longest a session lasts without a request, and at most, when nothing says otherwise. */
export const DEFAULT_SESSION = { idleMinutes: 720, maxHours: 168 } as const;

// A field here that the file does not have stays absent: what it is then is decided where it is
// used, so that a value given another way can be told from one that was written.
const access = z.strictObject({
  signIn: z
    .strictObject({
      organizationMembers: z
        .boolean()
        .optional()
        .describe("Whether the members of every connected organization may sign in. true when not set."),
      users: z
        .array(z.string().regex(LOGIN, "is not a login"))
        .optional()
        .describe("Logins that may sign in whether or not they are members of a connected organization."),
    })
    .prefault({}),
  session: z
    .strictObject({
      idleMinutes: z
        .number()
        .int()
        .min(5)
        .max(43_200)
        .optional()
        .describe(`How long a session lasts without a request. ${DEFAULT_SESSION.idleMinutes} when not set, half a day.`),
      maxHours: z
        .number()
        .int()
        .min(1)
        .max(8_760)
        .optional()
        .describe(`How long a session lasts at most, whatever the activity. ${DEFAULT_SESSION.maxHours} when not set, a week.`),
    })
    .prefault({}),
  badges: z
    .boolean()
    .optional()
    .describe(
      "Whether a score badge is served for every repository without sign-in, at an address that cannot be guessed. false when not set.",
    ),
});

const schedule = z.strictObject({
  cron: z.string().min(1).default("0 1 * * *").describe("Cron expression for the nightly run: five fields, or a nickname such as @daily."),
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

const packageName = z.string().regex(PACKAGE_NAME, "must be the name of a package, as the control repo's package.json has it");
const recipePattern = z.string().min(1).describe("A recipe of the package by its own id, or a glob of ids.");
const packageEntry = z
  .strictObject({
    name: packageName,
    as: z
      .string()
      .regex(ID_PATTERN, "must be lowercase letters, digits and dashes")
      .optional()
      .describe("The namespace its recipes get in the catalog, in place of the one the package's name gives."),
    include: z.array(recipePattern).min(1).optional().describe("The recipes of the package that enter the catalog. The others stay out."),
    exclude: z.array(recipePattern).min(1).optional().describe("The recipes of the package that stay out. The others enter the catalog."),
  })
  .refine(
    (entry) => entry.include === undefined || entry.exclude === undefined,
    "has both include and exclude: name what enters, or what stays out",
  );

export const configurationDocument = z.strictObject({
  apiVersion: z.literal(API_VERSION),
  kind: z.literal("Config"),
  connections: z.array(connection).default([]),
  schedule: schedule.prefault({}),
  scope: scope.prefault({}),
  catalog: z
    .strictObject({
      packages: z
        .array(z.union([packageName, packageEntry]))
        .default([])
        .refine((entries) => {
          const names = entries.map((entry) => (typeof entry === "string" ? entry : entry.name));
          return new Set(names).size === names.length;
        }, "names a package twice")
        .describe(
          "Packages of recipes that are part of the catalog. Each is a dependency in the control repo's package.json, named alone or with what to take of it.",
        ),
    })
    .prefault({}),
  execution: execution.prefault({}),
  retention: z
    .strictObject({
      evaluationDays: z.number().int().min(1).default(90),
      changeSetDays: z
        .number()
        .int()
        .min(0)
        .default(30)
        .describe("How long the content of a fix is kept after the fix ended. Its hash is kept for good."),
      previewDays: z.number().int().min(1).default(7).describe("How long a preview and what it found are kept."),
    })
    .prefault({}),
  remediation: remediation.prefault({}),
  access: access.prefault({}).describe("Who reaches the installation, and for how long."),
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

/** Fields that earlier versions read, and what to do about each where one is still written. */
const RETIRED_FIELDS: Readonly<Record<string, string>> = {
  "catalog.standard":
    "no longer a field: since 0.5 the product ships no recipes of its own. Remove it, and name the packages of recipes you use under catalog.packages (docs/upgrading.md)",
};

/**
 * A configuration as a catalog version holds it: what `parseConfiguration` gave when the version
 * was built, by the version of the product that built it. A field that has left the schema since
 * is left out — every version until 0.4 stored `catalog.standard` — so that what an older version
 * stored is still read. Whatever else does not fit is an error, as it is in a file.
 */
export function storedConfiguration(stored: unknown): Configuration {
  const first = configurationDocument.safeParse(stored);
  if (first.success) return first.data;
  if (!first.error.issues.every((issue) => issue.code === "unrecognized_keys")) throw first.error;
  const copy: unknown = structuredClone(stored);
  for (const issue of first.error.issues as z.core.$ZodIssueUnrecognizedKeys[]) {
    let holder: unknown = copy;
    for (const segment of issue.path) holder = (holder as Record<PropertyKey, unknown> | undefined)?.[segment];
    if (holder === null || typeof holder !== "object") continue;
    for (const key of issue.keys) delete (holder as Record<string, unknown>)[key];
  }
  return configurationDocument.parse(copy);
}

/** `storedConfiguration`, or nothing where what is stored cannot be read at all. */
export function storedConfigurationOrNone(stored: unknown): Configuration | undefined {
  try {
    return storedConfiguration(stored);
  } catch {
    return undefined;
  }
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
          issues.push({
            path: formatPath([...issue.path, key]),
            message: RETIRED_FIELDS[formatPath([...issue.path, key])] ?? "unknown field",
          });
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
    const at = (field: string) => `connections[${index}].${field}`;
    if (item.provider === "azure-devops") {
      if (item.project === undefined)
        issues.push({
          path: at("project"),
          message:
            "an Azure DevOps connection is an organization and one project of it: name the project (one connection for each project)",
        });
      else if (item.project.includes("/")) issues.push({ path: at("project"), message: "is the name of a project, which has no / in it" });
      if (item.organization.includes("/"))
        issues.push({
          path: at("organization"),
          message: "is the name of the organization alone, as in https://dev.azure.com/<organization>",
        });
      if (item.apiUrl !== undefined)
        issues.push({
          path: at("apiUrl"),
          message: "is not taken for Azure DevOps: the provider is Azure DevOps Services, at dev.azure.com",
        });
      if (item.allowWorkflows)
        issues.push({
          path: at("allowWorkflows"),
          message:
            "is GitHub's: at Azure DevOps a pipeline's file needs no permission of its own, and a fix may change one as any other file",
        });
    } else if (item.project !== undefined) {
      issues.push({ path: at("project"), message: "is Azure DevOps': a GitHub connection covers the organization, which has no projects" });
    }
  });
  if (!isValidTimeZone(parsed.data.schedule.timezone)) {
    issues.push({ path: "schedule.timezone", message: `"${parsed.data.schedule.timezone}" is not a known time zone` });
  }
  const { idleMinutes, maxHours } = parsed.data.access.session;
  if ((idleMinutes ?? DEFAULT_SESSION.idleMinutes) > (maxHours ?? DEFAULT_SESSION.maxHours) * 60) {
    issues.push({
      path: "access.session.idleMinutes",
      message: `cannot be longer than access.session.maxHours (${maxHours ?? DEFAULT_SESSION.maxHours} hours)`,
    });
  }
  const { A, B, C, D } = parsed.data.scoring.grades;
  if (!(A > B && B > C && C > D && D > 0)) {
    issues.push({ path: "scoring.grades", message: "must descend from A to D, each above 0" });
  }
  const unusable = cronProblem(parsed.data.schedule.cron);
  if (unusable !== undefined) {
    issues.push({ path: "schedule.cron", message: `"${parsed.data.schedule.cron}" is not a cron expression: ${unusable}` });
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

/**
 * What is wrong with a schedule, or undefined when it can be run: five fields — minute, hour,
 * day of month, month, day of week — with names where a month or a weekday goes, or a nickname
 * such as `@daily`. The runtime's own parser decides, so a value out of range is found here.
 */
export function cronProblem(expression: string): string | undefined {
  try {
    Bun.cron.parse(expression);
    return undefined;
  } catch (error) {
    return (error as Error).message.replace(/^Invalid cron expression:\s*/, "");
  }
}

export function isValidCron(expression: string): boolean {
  return cronProblem(expression) === undefined;
}

/** JSON Schema of `lanterna-rubra.yml`, for editor validation and completion. */
export function configurationJsonSchema(): Record<string, unknown> {
  return {
    $id: "https://lanterna-rubra/schemas/config.schema.json",
    title: "Lanterna Rubra configuration",
    ...z.toJSONSchema(configurationDocument, { unrepresentable: "any", io: "input" }),
  };
}
