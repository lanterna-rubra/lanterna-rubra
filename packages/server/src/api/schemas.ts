import { z } from "zod";

const timestamp = z.iso.datetime().describe("ISO 8601 timestamp, UTC");
const nullableTimestamp = timestamp.nullable();
export const STATUS_VALUES = ["pass", "fail", "not_applicable", "blocked", "exempt", "error"] as const;
const status = z.enum(STATUS_VALUES);

export const errorBody = z.object({
  error: z.object({
    code: z.enum(["unauthorized", "forbidden", "not_found", "invalid_request", "conflict", "rate_limited", "unavailable", "internal"]),
    message: z.string(),
    details: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});

export const page = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    nextCursor: z.string().nullable().describe("Pass as `cursor` to get the next page; null on the last page."),
  });

export const pagination = {
  limit: z.coerce.number().int().min(1).max(500).default(100).describe("Items per page."),
  cursor: z.string().optional().describe("The `nextCursor` of the previous page."),
};

const many = z.union([z.string(), z.array(z.string())]).transform((value) => (Array.isArray(value) ? value : [value]));

export const connection = z.object({
  id: z.string(),
  provider: z.string(),
  organization: z.string(),
  apiUrl: z.string().nullable(),
  lastSyncedAt: nullableTimestamp,
  lastSyncError: z.string().nullable(),
  directorySyncedAt: nullableTimestamp,
  rateLimits: z.record(z.string(), z.object({ limit: z.number(), remaining: z.number(), resetAt: z.string() })),
  pausedUntil: nullableTimestamp.describe("Jobs that need this connection's API wait until then."),
  removed: z.boolean().describe("True when the connection is no longer in the configuration."),
});

export const repository = z.object({
  id: z.number().int(),
  connectionId: z.string(),
  name: z.string(),
  fullName: z.string(),
  url: z.string(),
  defaultBranch: z.string().nullable(),
  headSha: z.string().nullable(),
  visibility: z.string(),
  archived: z.boolean(),
  disabled: z.boolean(),
  empty: z.boolean(),
  fork: z.boolean(),
  topics: z.array(z.string()),
  languages: z.array(z.string()),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])),
  inScope: z.boolean(),
  excludedReason: z.string().nullable().describe("Why the repository is not evaluated: archived, disabled, empty, fork or deleted."),
  pushedAt: nullableTimestamp,
  firstSeenAt: timestamp,
  lastSeenAt: timestamp,
  deletedAt: nullableTimestamp,
});

const statusCounts = z.record(z.string(), z.number().int()).describe("Number of results per status.");

export const repositoryDetail = repository.extend({
  settings: z.record(z.string(), z.unknown()).describe("The normalized settings snapshot recipes read."),
  results: statusCounts,
});

export const result = z.object({
  repositoryId: z.number().int(),
  repository: z.string().describe("Full name of the repository."),
  recipeId: z.string(),
  status: status.describe("The status that counts."),
  rawStatus: status.describe("What the evaluation produced, before exemptions."),
  since: timestamp.describe("Since when the status has been what it is."),
  evaluatedAt: timestamp,
  headSha: z.string().nullable(),
  recipeDigest: z.string(),
  runId: z.number().int(),
  fingerprint: z.string(),
  message: z.string().nullable(),
  evidence: z.array(z.object({ path: z.string().optional(), line: z.number().optional(), detail: z.string() })),
  evidenceTruncated: z.boolean(),
  blockedBy: z.array(z.string()).nullable(),
  error: z.object({ kind: z.string(), message: z.string() }).nullable(),
});

export const transition = z.object({
  id: z.number().int(),
  from: status.nullable().describe("Null for the first result of the pair."),
  to: status,
  at: timestamp,
  runId: z.number().int(),
  headSha: z.string().nullable(),
  recipeDigest: z.string(),
});

const manifest = z.object({
  version: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  docsUrl: z.string().optional(),
  dependsOn: z.array(z.string()),
  inputs: z.array(z.string()),
  providers: z.array(z.string()).optional(),
  network: z.array(z.string()),
  ttl: z.string().optional(),
  hasFix: z.boolean(),
  hasParams: z.boolean(),
});

export const recipe = z.object({
  id: z.string(),
  title: z.string(),
  severity: z.string(),
  category: z.string().nullable(),
  active: z.boolean().describe("Whether the recipe is part of the active catalog version."),
  kind: z.enum(["code", "yaml", "standard"]).nullable(),
  origin: z.enum(["standard", "local"]).nullable(),
  file: z.string().nullable(),
  digest: z.string().nullable(),
  manifest: manifest.nullable(),
  firstSeenAt: timestamp,
});

export const recipeDetail = recipe.extend({ results: statusCounts });

export const catalogVersion = z.object({
  id: z.number().int(),
  controlCommit: z.string().nullable(),
  digest: z.string(),
  engineVersion: z.string(),
  createdAt: timestamp,
  active: z.boolean(),
  recipes: z.number().int(),
  issues: z.array(
    z.object({ severity: z.string(), code: z.string(), message: z.string(), file: z.string().optional(), recipeId: z.string().optional() }),
  ),
});

export const catalogVersionDetail = catalogVersion.extend({
  config: z.record(z.string(), z.unknown()),
  recipeDigests: z.array(z.object({ id: z.string(), digest: z.string(), version: z.string(), kind: z.string(), origin: z.string() })),
});

export const RUN_KINDS = ["incremental", "full", "rescan", "recipe"] as const;
export const run = z.object({
  id: z.number().int(),
  kind: z.enum(RUN_KINDS),
  status: z.enum(["pending", "running", "completed", "failed", "skipped"]),
  trigger: z.enum(["schedule", "api", "startup"]),
  requestedBy: z.string().nullable(),
  params: z.object({ repositoryId: z.number().optional(), recipeId: z.string().optional() }),
  catalogVersionId: z.number().int().nullable(),
  stage: z.string().nullable().describe("The stage in progress, or the one that failed."),
  stages: z.record(
    z.string(),
    z.object({ startedAt: z.string(), finishedAt: z.string().optional(), detail: z.record(z.string(), z.unknown()).optional() }),
  ),
  health: z
    .record(z.string(), z.unknown())
    .describe("What the run did: repositories planned, evaluated, carried forward and failed; errors; API calls per connection."),
  error: z.string().nullable(),
  scheduledFor: nullableTimestamp,
  createdAt: timestamp,
  startedAt: nullableTimestamp,
  finishedAt: nullableTimestamp,
});

export const evaluation = z.object({
  id: z.number().int(),
  runId: z.number().int(),
  jobId: z.number().int().nullable(),
  repositoryId: z.number().int(),
  recipeId: z.string(),
  status,
  fingerprint: z.string(),
  headSha: z.string().nullable(),
  recipeDigest: z.string(),
  durationMs: z.number().int(),
  message: z.string().nullable(),
  error: z.object({ kind: z.string(), message: z.string() }).nullable(),
  logs: z.array(z.object({ level: z.string(), message: z.string(), fields: z.record(z.string(), z.unknown()).optional() })).nullable(),
  inconsistent: z.boolean().describe("A carried-forward result that came out differently when re-evaluated."),
  createdAt: timestamp,
});

export const auditEntry = z.object({
  id: z.number().int(),
  at: timestamp,
  actor: z.string(),
  action: z.string(),
  resourceType: z.string().nullable(),
  resourceId: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
});

export const serverStatus = z.object({
  version: z.string(),
  activeCatalogVersionId: z.number().int().nullable(),
  scheduler: z.object({ leader: z.string().nullable() }),
  workers: z.array(
    z.object({
      id: z.string(),
      hostname: z.string(),
      version: z.string(),
      isolation: z.string(),
      concurrency: z.number().int(),
      activeJobs: z.number().int(),
      lastSeenAt: timestamp,
    }),
  ),
  queue: z.object({ queued: z.number().int(), active: z.number().int() }),
  repositories: z.object({ total: z.number().int(), inScope: z.number().int(), excluded: z.record(z.string(), z.number().int()) }),
  currentRun: run.nullable(),
  lastFinishedRun: run.nullable(),
});

export const idParam = z.object({ id: z.coerce.number().int().positive() });
export const recipeIdParam = z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/) });

export const repositoryQuery = z.object({
  ...pagination,
  connection: z.string().optional().describe("Only repositories of this connection."),
  inScope: z.enum(["true", "false"]).optional().describe("Only repositories that are, or are not, evaluated."),
  q: z.string().optional().describe("Only repositories whose full name contains this text."),
  topic: many.optional().describe("Only repositories with this topic. Repeat for several; all must be present."),
  attribute: many
    .optional()
    .describe("`name:value`. Only repositories whose attribute has that value. Repeat for several; all must match."),
});

export const resultQuery = z.object({
  ...pagination,
  status: many.pipe(z.array(status)).optional().describe("Only results with this status. Repeat for several."),
});

export const evaluationQuery = z.object({
  ...pagination,
  runId: z.coerce.number().int().optional(),
  repositoryId: z.coerce.number().int().optional(),
  recipeId: z.string().optional(),
  status: many.pipe(z.array(status)).optional(),
  inconsistent: z.enum(["true", "false"]).optional(),
});

export const runQuery = z.object({
  ...pagination,
  status: many.pipe(z.array(z.enum(["pending", "running", "completed", "failed", "skipped"]))).optional(),
  kind: many.pipe(z.array(z.enum(RUN_KINDS))).optional(),
});

export const pageQuery = z.object({ ...pagination });
export const createRunBody = z.object({
  kind: z.enum(["incremental", "full"]).default("incremental").describe("`full` ignores fingerprints and re-evaluates everything."),
});
