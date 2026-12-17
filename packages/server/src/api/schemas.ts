import { z } from "zod";

const timestamp = z.iso.datetime().describe("ISO 8601 timestamp, UTC");
const nullableTimestamp = timestamp.nullable();
export const STATUS_VALUES = ["pass", "fail", "not_applicable", "blocked", "exempt", "error"] as const;
const status = z.enum(STATUS_VALUES);

export const errorBody = z.object({
  error: z.object({
    code: z
      .enum([
        "unauthorized",
        "forbidden",
        "not_found",
        "invalid_request",
        "conflict",
        "rate_limited",
        "unavailable",
        "internal",
        // Why a fix cannot be had (409). `read_only`: the connection cannot be written to.
        "read_only",
        "no_fix",
        "fix_disabled",
        "not_failing",
        "fix_in_progress",
        "declined",
        "paused",
        "repository_limit",
      ])
      .describe("A word for the error, for a program. The last eight say why a fix cannot be had."),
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

const counts = z.object({
  pass: z.number().int(),
  fail: z.number().int(),
  not_applicable: z.number().int(),
  blocked: z.number().int(),
  exempt: z.number().int(),
  error: z.number().int(),
});

export const score = z.object({
  score: z.number().nullable().describe("0 to 100; null when nothing enforced has passed or failed — unscored, neither 0 nor 100."),
  grade: z.enum(["A", "B", "C", "D", "F"]).nullable(),
  capped: z.boolean().describe("The grade is held down by a failing critical recipe."),
  passedWeight: z.number(),
  failedWeight: z.number(),
  criticalFailures: z.number().int(),
  enforced: counts.describe("Results of enforced recipes, by the status that counts."),
  advisory: counts.describe("Results of advisory recipes: shown, outside the score."),
  policies: z.array(z.string()).describe("The policies that match the repository, lowest priority first."),
  computedAt: timestamp,
});

const owner = z.object({ kind: z.enum(["team", "user"]), id: z.string(), name: z.string().optional() });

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
  owners: z.array(owner).describe("Who the repository belongs to, as far as the installation knows."),
  score: score.nullable().describe("Null for a repository that is not evaluated, or not yet."),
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
  enforcement: z
    .enum(["advisory", "enforced"])
    .nullable()
    .describe("How the policies apply the recipe here. Null: evaluated only because an applied recipe depends on it."),
  weight: z.number().nullable().describe("What the result weighs in the score."),
  policy: z.string().nullable().describe("The policy whose entry decided."),
  exemptionId: z.string().nullable().describe("The exemption that makes the status `exempt`."),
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
  to: z.enum([...STATUS_VALUES, "retired"]).describe("`retired`: no policy applies the recipe to the repository any more."),
  at: timestamp,
  cause: z
    .string()
    .nullable()
    .describe("Null when an evaluation changed the status; otherwise `exemption`, `exemption_ended` or `retired`."),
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
  latest: z
    .object({
      day: z.iso.date(),
      compliance: z
        .number()
        .nullable()
        .describe("Of the repositories it is applied to, the share that pass. Null when it is applied to none."),
      enforced: counts,
      advisory: counts,
    })
    .nullable()
    .describe("The recipe's figures on the latest day that has a snapshot. Null before the first one."),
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

export const RUN_KINDS = ["incremental", "full", "rescan", "recipe", "fix"] as const;
export const run = z.object({
  id: z.number().int(),
  kind: z.enum(RUN_KINDS),
  status: z.enum(["pending", "running", "completed", "failed", "skipped"]),
  trigger: z.enum(["schedule", "api", "startup"]),
  requestedBy: z.string().nullable(),
  params: z.object({ repositoryId: z.number().optional(), recipeId: z.string().optional(), fixAttemptId: z.number().optional() }),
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

export const badge = z.object({
  enabled: z.boolean().describe("Whether this installation serves score badges (LR_BADGES)."),
  path: z.string().nullable().describe("The address of the badge on this server, served to anyone who has it. Null when badges are off."),
});

export const apiToken = z.object({
  id: z.number().int(),
  name: z.string(),
  hint: z.string().describe("The last characters of the token: enough to tell which one this is, and nothing more."),
  permissions: z.array(z.string()).describe("What the token may do, of the permissions in `x-permissions`."),
  state: z.enum(["active", "expired", "revoked"]),
  createdBy: z.string(),
  createdAt: timestamp,
  expiresAt: timestamp,
  lastUsedAt: timestamp.nullable().describe("Recorded at most once a minute."),
  revokedAt: timestamp.nullable(),
  revokedBy: z.string().nullable(),
});

export const createdApiToken = apiToken.extend({
  token: z.string().describe("The token itself. This answer is the only place it ever appears: the server keeps a hash."),
});

export const newApiToken = z.object({
  name: z.string().trim().min(1).max(100).describe("What it is for. Appears in the audit log and on the runs it asks for."),
  permissions: z.array(z.string()).min(1).describe("Permissions of `x-permissions`, none of which the caller lacks. Not `tokens:manage`."),
  expiresInDays: z.number().int().min(1).max(366).describe("How long it works for."),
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
  visibility: z.string().optional().describe("Only repositories of this visibility."),
  grade: many
    .pipe(z.array(z.enum(["A", "B", "C", "D", "F"])))
    .optional()
    .describe("Only repositories with this grade. Repeat for several."),
  policy: z.string().optional().describe("Only repositories this policy matches."),
  sort: z
    .enum(["id", "score", "-score"])
    .default("id")
    .describe("`score`: lowest first. `-score`: highest first. Repositories without a score come last."),
});

export const resultQuery = z.object({
  ...pagination,
  status: many.pipe(z.array(status)).optional().describe("Only results whose status that counts is this. Repeat for several."),
  rawStatus: many.pipe(z.array(status)).optional().describe("Only results whose evaluation produced this. Repeat for several."),
  enforcement: many
    .pipe(z.array(z.enum(["advisory", "enforced", "none"])))
    .optional()
    .describe("Only results applied this way; `none` for recipes evaluated only as a dependency."),
  policy: z.string().optional().describe("Only results decided by this policy."),
  exemption: z.string().optional().describe("Only results exempted by this exemption."),
});

// ---------------------------------------------------------------------------------------------
// Policies, exemptions, scores over time, findings
// ---------------------------------------------------------------------------------------------

const day = z.iso.date().describe("A calendar day, YYYY-MM-DD, in the schedule's time zone.");
const selector = z.object({
  attributes: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number(), z.boolean()]))]))
    .optional(),
  exclude: z.array(z.object({ repo: z.string() })).optional(),
});

export const policy = z.object({
  name: z.string(),
  priority: z.number().int(),
  description: z.string().nullable(),
  file: z.string().nullable(),
  implicit: z.boolean().describe("True for the policy that stands in when the control repo has none: every recipe, enforced, everywhere."),
  selector,
  recipes: z.array(
    z.object({
      id: z.string(),
      enforcement: z.enum(["off", "advisory", "enforced"]),
      params: z.unknown().describe("Null: the recipe's defaults."),
      weight: z.number().nullable(),
      fixMode: z.enum(["disabled", "manual", "auto"]),
    }),
  ),
});

export const repositoryPolicies = z.object({
  repositoryId: z.number().int(),
  catalogVersionId: z.number().int().nullable(),
  matched: z.array(z.string()).describe("The policies that match, lowest priority first."),
  applied: z.array(
    z.object({
      recipeId: z.string(),
      enforcement: z.enum(["advisory", "enforced"]),
      weight: z.number(),
      policy: z.string().describe("The policy whose entry won."),
      params: z.unknown().describe("Null: the recipe's defaults."),
      fixMode: z.enum(["disabled", "manual", "auto"]),
      exemptionId: z.string().nullable().describe("An active exemption that covers the recipe here."),
    }),
  ),
  implied: z.array(z.string()).describe("Recipes no policy applies here, evaluated because an applied recipe depends on them."),
});

export const EXEMPTION_STATES = ["active", "expiring", "expired", "permanent", "removed"] as const;
export const exemption = z.object({
  id: z.string(),
  recipeId: z.string(),
  repos: z.union([z.array(z.string()), selector]),
  reason: z.string(),
  ticket: z.string().nullable(),
  expires: day.nullable(),
  permanent: z.boolean(),
  file: z.string().nullable(),
  state: z.enum(EXEMPTION_STATES).describe("`expiring`: active, and ends within 14 days. `removed`: no longer in the control repo."),
  daysLeft: z.number().int().nullable().describe("Days until it ends, its last day included; negative once it has."),
  ageDays: z.number().int().describe("Days since it first appeared."),
  firstSeenAt: timestamp,
  firstCatalogVersionId: z.number().int(),
  firstCommit: z.string().nullable().describe("The commit of the control repo in which it first appeared."),
  approvedBy: z.string().nullable(),
  removedAt: nullableTimestamp,
  covered: z
    .object({ results: z.number().int(), passing: z.number().int(), failing: z.number().int() })
    .describe("The results it exempts today. `passing` are those that would pass without it: the exemption can go."),
});

export const exemptionQuery = z.object({
  ...pagination,
  state: many
    .pipe(z.array(z.enum(EXEMPTION_STATES)))
    .optional()
    .describe("Only exemptions in this state. Repeat for several."),
  recipe: z.string().optional(),
});

const metrics = z.object({
  open: z.number().int().describe("Open findings of enforced recipes at the end of the day."),
  opened: z.number().int(),
  fixed: z.number().int(),
  regressions: z.number().int().describe("Findings opened that day on something that had been fixed before."),
  resolveSeconds: z.number().describe("From opening to fixing, summed over `fixed`. Mean time to resolve is this over `fixed`."),
  ages: z.array(z.number().int()).describe("Open findings by age in days: up to 7, up to 30, up to 90, older."),
  exempt: z.number().int(),
  exemptDays: z.number().describe("Days the exempt results have been exempt, summed over `exempt`."),
});

export const repositoryDay = z.object({
  day,
  score: z.number().nullable(),
  grade: z.string().nullable(),
  passedWeight: z.number(),
  failedWeight: z.number(),
  failing: z.number().int().describe("Enforced recipes failing."),
  advisoryFailing: z.number().int(),
  metrics,
});

export const rollup = z.object({
  day,
  dimension: z.string().describe("`all`, `connection`, `organization`, `visibility`, or an attribute named under `rollups.dimensions`."),
  value: z.string(),
  score: z.number().nullable().describe("The mean of the scores of the scored repositories."),
  repositories: z.number().int(),
  unscored: z.number().int(),
  grades: z.record(z.string(), z.number().int()),
  metrics,
});

export const recipeDay = z.object({
  day,
  recipeId: z.string(),
  enforced: counts,
  advisory: counts,
  compliance: z.number().nullable().describe("Passing ÷ (passing + failing) where the recipe is applied. 0 to 1."),
  metrics,
});

export const annotation = z.object({
  id: z.number().int(),
  day,
  catalogVersionId: z.number().int().nullable(),
  kind: z.string().describe("`recipe_added`, `policy_changed`, `scoring_changed`, `exemption_begun`, `exemption_expired`, and the like."),
  subject: z.string().describe("The recipe, policy or exemption it is about."),
  detail: z.record(z.string(), z.unknown()),
});

const mover = z.object({ repositoryId: z.number().int(), repository: z.string(), from: z.number(), to: z.number(), delta: z.number() });
export const movers = z.object({ from: day.nullable(), to: day.nullable(), risers: z.array(mover), fallers: z.array(mover) });

export const periodQuery = z.object({
  ...pagination,
  from: day.optional().describe("First day. Default: 30 days before `to`."),
  to: day.optional().describe("Last day. Default: the latest day that has a snapshot."),
});
export const rollupQuery = z.object({
  ...pagination,
  dimension: z.string().optional().describe("Only values of this dimension."),
  day: day.optional().describe("Default: the latest day that has a snapshot."),
});
export const rollupTrendQuery = periodQuery.extend({ value: z.string().describe("The value of the dimension.") });
export const moversQuery = z.object({
  from: day.optional().describe("Default: 7 days before `to`, or the nearest earlier day that has a snapshot."),
  to: day.optional().describe("Default: the latest day that has a snapshot."),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});
export const dimensionParam = z.object({ dimension: z.string().min(1) });

export const attribute = z.object({
  name: z.string(),
  values: z.array(z.object({ value: z.string(), repositories: z.number().int() })).describe("The most common values, at most 200."),
});

export const finding = z.object({
  id: z.number().int(),
  repositoryId: z.number().int(),
  repository: z.string(),
  recipeId: z.string(),
  title: z.string(),
  severity: z.string(),
  enforcement: z.enum(["advisory", "enforced"]),
  regression: z.boolean().describe("It opened on something that had been fixed before."),
  openedAt: timestamp,
  closedAt: nullableTimestamp,
  closeReason: z
    .enum(["fixed", "exempted", "not_applicable", "not_applied", "out_of_scope"])
    .nullable()
    .describe("Why it ended. `not_applied`: no policy applies the recipe there any more."),
  ageDays: z.number().int().describe("Days it has been, or was, open."),
  message: z.string().nullable().describe("What the recipe says now. Null once the finding is closed."),
});

export const findingQuery = z.object({
  ...pagination,
  state: z.enum(["open", "closed", "all"]).default("open"),
  recipe: z.string().optional(),
  repositoryId: z.coerce.number().int().optional(),
  severity: many
    .pipe(z.array(z.enum(["critical", "high", "medium", "low"])))
    .optional()
    .describe("Repeat for several."),
  enforcement: z.enum(["advisory", "enforced"]).optional(),
  regression: z.enum(["true", "false"]).optional(),
  minAgeDays: z.coerce.number().int().min(0).optional().describe("Only findings open at least this long."),
  maxAgeDays: z.coerce.number().int().min(0).optional(),
  attribute: many.optional().describe("`name:value`. Only findings of repositories whose attribute has that value."),
});

export const findingSummaryQuery = findingQuery.omit({ limit: true, cursor: true });
export const findingSummary = z.object({
  total: z.number().int(),
  regressions: z.number().int(),
  bySeverity: z.object({ critical: z.number().int(), high: z.number().int(), medium: z.number().int(), low: z.number().int() }),
  byEnforcement: z.object({ enforced: z.number().int(), advisory: z.number().int() }),
  oldestDays: z.number().int().nullable().describe("The age of the oldest of them, in days."),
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

// ---------------------------------------------------------------------------------------------
// Fixes
// ---------------------------------------------------------------------------------------------

export const FIX_STATE_NAMES = [
  "requested",
  "generating",
  "verified",
  "delivering",
  "open",
  "merged",
  "declined",
  "obsolete",
  "rejected",
  "not_needed",
  "failed",
  "abandoned",
  "dry_run",
] as const;

export const fix = z.object({
  id: z.number().int(),
  repositoryId: z.number().int(),
  repository: z.string().describe("Full name of the repository."),
  recipeId: z.string(),
  state: z
    .enum(FIX_STATE_NAMES)
    .describe(
      "Under way: `requested`, `generating`, `verified`, `delivering`, `open` (its pull request is open). Ended: `merged`, `declined` (closed by a person), `obsolete` (closed by the engine: no longer needed), `rejected` (the fix was discarded), `not_needed` (the recipe was not failing), `failed`, `abandoned` (the branch or the repository is gone), `dry_run` (verified and, as asked, not delivered).",
    ),
  reason: z.string().nullable().describe("Why it is in the state it is in."),
  origin: z.enum(["person", "auto", "campaign"]),
  requestedBy: z.string(),
  previewOnly: z.boolean().describe("Only the change was asked for: nothing is delivered."),
  runId: z.number().int().nullable().describe("The run that carries it."),
  findingId: z.number().int().nullable(),
  baseSha: z.string().nullable().describe("The commit the fix was verified on."),
  changeSetHash: z.string().nullable(),
  title: z.string().nullable(),
  stats: z
    .object({
      files: z.number().int(),
      bytes: z.number().int(),
      created: z.number().int(),
      modified: z.number().int(),
      deleted: z.number().int(),
    })
    .nullable(),
  branch: z.string().nullable(),
  pullRequest: z.object({ number: z.number().int(), url: z.string() }).nullable(),
  takenOver: z.boolean().describe("A person's commits are on the branch: the engine leaves it alone."),
  effect: z.enum(["fixed", "none"]).nullable().describe("For a merged fix: whether the finding closed afterwards."),
  diffAvailable: z
    .boolean()
    .describe("Whether the change is still stored. Its content is kept for a while after a fix ends; its hash for good."),
  requestedAt: timestamp,
  generatedAt: nullableTimestamp,
  openedAt: nullableTimestamp,
  mergedAt: nullableTimestamp,
  closedAt: nullableTimestamp,
  endedAt: nullableTimestamp,
});

export const fixDetail = fix.extend({
  body: z.string().nullable().describe("What the fix says it changes, in the recipe's words."),
  findingMessage: z.string().nullable().describe("What was wrong, as the check said when the fix was generated."),
  files: z.array(z.object({ path: z.string(), action: z.enum(["create", "modify", "delete"]), mode: z.string() })),
  events: z
    .array(z.object({ at: timestamp, from: z.string().nullable(), to: z.string(), cause: z.string() }))
    .describe("Its history, oldest first."),
});

export const fixDiff = z.object({
  id: z.number().int(),
  available: z.boolean(),
  changeSetHash: z.string().nullable(),
  baseSha: z.string().nullable(),
  files: z.array(z.object({ path: z.string(), action: z.enum(["create", "modify", "delete"]) })),
  diff: z.string().describe("A unified diff of every file, as `lr fix --dry-run` prints it. Empty when the content is no longer stored."),
});

export const fixQuery = z.object({
  ...pagination,
  state: many
    .pipe(z.array(z.enum(FIX_STATE_NAMES)))
    .optional()
    .describe("Only fixes in this state. Repeat for several."),
  recipe: z.string().optional(),
  repositoryId: z.coerce.number().int().optional(),
  olderThanDays: z.coerce.number().int().min(0).optional().describe("Only fixes asked for at least this many days ago."),
});

export const fixParams = z.object({ id: z.coerce.number().int().positive(), recipeId: z.string().regex(/^[a-z0-9][a-z0-9-]*$/) });

export const proposeFixBody = z
  .object({
    preview: z.boolean().default(false).describe("Stop at the verified change: show it, deliver nothing."),
    override: z
      .boolean()
      .default(false)
      .describe("Ask although a pull request for this finding was declined and its cool-down still runs."),
  })
  .default({ preview: false, override: false });

export const fixability = z.object({
  repositoryId: z.number().int(),
  recipeId: z.string(),
  canPropose: z.boolean(),
  canPreview: z.boolean(),
  refusal: z.object({ code: z.string(), reason: z.string() }).nullable().describe("Why a fix cannot be proposed, when it cannot."),
  declinedUntil: nullableTimestamp.describe("A pull request for this finding was declined; nothing is proposed by itself before then."),
  live: fix.nullable().describe("The fix that is under way for this pair."),
  last: fix.nullable().describe("The latest fix that ended."),
});

export const remediationStatus = z.object({
  remediator: z.object({ leader: z.string().nullable() }),
  paused: z.boolean().describe("Whether anything stops every write: the control repo, or an operator."),
  pausedByConfiguration: z.boolean(),
  pausedByOperator: z.object({ by: z.string(), at: timestamp, reason: z.string().nullable() }).nullable(),
  dryRun: z.boolean(),
  connections: z.array(
    z.object({
      id: z.string(),
      declared: z.enum(["read-only", "read-write"]),
      mode: z
        .enum(["read-only", "read-write"])
        .describe("The mode in effect: the lesser of what is declared and what the provider grants."),
      code: z.string().nullable().describe("Why it is read-only: `not_declared`, `not_granted`, `no_remediator`, `removed`."),
      reason: z.string().nullable(),
      missing: z.array(z.string()).describe("Permissions the provider would have to grant."),
      workflows: z.boolean().describe("Whether a fix may change workflow files there."),
      checkedAt: nullableTimestamp.describe("When the provider was last asked what it grants."),
    }),
  ),
  limits: z.object({
    maxOpenPerRepository: z.number().int(),
    maxNewPerRun: z.number().int(),
    maxNewPerRecipePerRun: z.number().int(),
    declineCooldownDays: z.number().int(),
  }),
  fixes: z.record(z.string(), z.number().int()).describe("Fixes by state."),
});

export const pauseBody = z.object({ reason: z.string().max(500).optional() }).default({});
export const remediationSwitch = z.object({
  paused: z.boolean().describe("Whether writing is stopped now. Still true after a resume when the control repo pauses it too."),
  changed: z.boolean().describe("Whether this request changed anything."),
});
