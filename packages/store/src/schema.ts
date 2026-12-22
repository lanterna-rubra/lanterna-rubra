import type { Exemption, Policy } from "@lanterna-rubra/core";
import type { ColumnType, Generated, Kysely } from "kysely";
import { sql } from "kysely";
import type { Migration } from "kysely/migration";

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type GeneratedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** A `jsonb` column: read as a value, written as its JSON text. */
type Json<T> = ColumnType<T, string, string>;
type GeneratedJson<T> = ColumnType<T, string | undefined, string>;

export interface StoredRateLimit {
  limit: number;
  remaining: number;
  resetAt: string;
}

export interface ConnectionTable {
  id: string;
  provider: string;
  organization: string;
  /** The project of the organization that the connection covers, at a provider that has projects. */
  project: string | null;
  api_url: string | null;
  /** The pace of downloads the control repo gives this connection, in its provider's unit. Null: the provider's default. */
  pace_per_minute: number | null;
  directory: Json<{ members: string[]; teams?: Record<string, string[]> }> | null;
  directory_hash: string | null;
  directory_synced_at: Timestamp | null;
  rate_limits: GeneratedJson<Record<string, StoredRateLimit>>;
  /** Jobs that need this connection's API wait until then. */
  paused_until: Timestamp | null;
  last_synced_at: Timestamp | null;
  last_sync_error: string | null;
  removed_at: Timestamp | null;
  created_at: GeneratedTimestamp;
  /** M3: what the control repo declares: whether the engine may open pull requests here. */
  mode: Generated<"read-only" | "read-write">;
  /** M3: whether a fix may change a workflow file here. */
  allow_workflows: Generated<boolean>;
  /** M3: what the provider grants, as found at the last inventory sync. Null: never asked. */
  write_access: Json<StoredWriteAccess> | null;
}

/** Whether the provider lets the engine write, and what is missing when it does not. */
export interface StoredWriteAccess {
  granted: boolean;
  /** Permissions the provider would have to grant, in its own words. */
  missing: string[];
  /** Whether workflow files may be changed as well. */
  workflows: boolean;
  /** Why not, when it is not a matter of permissions: a personal token, for one. */
  reason?: string;
  checkedAt: string;
}

export interface RepositoryTable {
  id: Generated<number>;
  /** What the address of the repository's score badge contains instead of a sign-in: random, and its own. */
  badge_key: Generated<string>;
  connection_id: string;
  /** The provider's immutable identifier. */
  provider_id: string;
  name: string;
  full_name: string;
  url: string;
  default_branch: string | null;
  head_sha: string | null;
  visibility: string;
  archived: boolean;
  disabled: boolean;
  empty: boolean;
  fork: boolean;
  topics: Json<string[]>;
  languages: Json<string[]>;
  attributes: Json<Record<string, string | number | boolean | string[]>>;
  settings: Json<Record<string, unknown>>;
  settings_hash: string;
  /** Hash of what recipes see of the repository itself. Part of every fingerprint. */
  descriptor_hash: string;
  in_scope: boolean;
  excluded_reason: string | null;
  /** Who the repository belongs to, as the ownership resolver answered at the last sync. */
  owners: GeneratedJson<Array<{ kind: "team" | "user"; id: string; name?: string }>>;
  provider_created_at: Timestamp | null;
  pushed_at: Timestamp | null;
  first_seen_at: GeneratedTimestamp;
  last_seen_at: Timestamp;
  deleted_at: Timestamp | null;
}

export interface CatalogVersionTable {
  id: Generated<number>;
  /** Hash of everything the build depends on; a build is reused when it matches. */
  source_key: string;
  control_commit: string | null;
  digest: string;
  config: Json<Record<string, unknown>>;
  issues: Json<Array<{ severity: string; code: string; message: string; file?: string; recipeId?: string }>>;
  /** Policies and exemptions as they were in the control repo. Null for a version built before they existed. */
  governance: Json<StoredGovernance> | null;
  /** M3: the control repo's templates, by name, for fixes. Null for a version built before fixes ran on the server. */
  templates: Json<Record<string, string>> | null;
  /** M3: built for `lr preview` from a ref. Never the catalog of a run that records results, and never "what the control repo says now". */
  preview: Generated<boolean>;
  engine_version: string;
  created_at: GeneratedTimestamp;
}

/** The policies and exemptions of a catalog version. Immutable with it. */
export interface StoredGovernance {
  /** True when the control repo has no `policies/`: every recipe is enforced everywhere. */
  implicit: boolean;
  policies: Policy[];
  exemptions: Exemption[];
}

export interface RecipeManifestRecord {
  id: string;
  version: string;
  title: string;
  description: string;
  severity: "critical" | "high" | "medium" | "low";
  category?: string;
  tags: string[];
  docsUrl?: string;
  dependsOn: string[];
  inputs: Array<"content" | "settings" | "org" | "external" | "clock">;
  providers?: string[];
  network: string[];
  /** The secrets the recipe declares, by name. Absent from a catalog stored before recipes could declare any. */
  secrets?: string[];
  ttl?: string;
  hasFix: boolean;
  hasParams: boolean;
}

export interface RecipeTable {
  id: string;
  title: string;
  severity: string;
  category: string | null;
  first_seen_at: GeneratedTimestamp;
  last_catalog_version_id: number;
}

export interface RecipeVersionTable {
  digest: string;
  recipe_id: string;
  version: string;
  /** `standard`: a recipe of the standard catalog the product shipped before 0.5. Stored then, never since. */
  kind: "code" | "yaml" | "standard";
  /**
   * Where the recipe came from when this digest was first stored. The same content may reach
   * a later catalog version from elsewhere — a package's recipe copied into the control repo —
   * so `catalog_recipe.origin` is what a catalog version says, and this is what stands in for
   * versions stored before it existed.
   */
  origin: "standard" | "local" | "package";
  file: string | null;
  manifest: Json<RecipeManifestRecord>;
  /** The bundle of a code recipe or the document of a declarative one. Null for built-in code. */
  source: string | null;
  created_at: GeneratedTimestamp;
}

export interface CatalogRecipeTable {
  catalog_version_id: number;
  recipe_id: string;
  digest: string;
  /** Where the recipe came from in this catalog version. Null in versions stored before packages. */
  origin: "standard" | "local" | "package" | null;
  /** The package a recipe of origin `package` came from, and the version that was installed. */
  package: string | null;
  package_version: string | null;
}

export type RunKind = "incremental" | "full" | "rescan" | "recipe" | "fix" | "campaign" | "preview";
export type RunStatus = "pending" | "running" | "completed" | "failed" | "skipped";

/** What a run is about, when it is not about everything. */
export interface RunParams {
  repositoryId?: number;
  recipeId?: string;
  fixAttemptId?: number;
  campaignId?: number;
  previewId?: number;
}

export interface RunTable {
  id: Generated<number>;
  kind: RunKind;
  status: RunStatus;
  trigger: "schedule" | "api" | "startup";
  requested_by: string | null;
  params: GeneratedJson<RunParams>;
  catalog_version_id: number | null;
  /** The stage in progress, or the one that failed. */
  stage: string | null;
  stages: GeneratedJson<Record<string, { startedAt: string; finishedAt?: string; detail?: Record<string, unknown> }>>;
  health: GeneratedJson<Record<string, unknown>>;
  /** The moment the run's fingerprints are computed against. Fixed when the run starts. */
  clock: Timestamp | null;
  error: string | null;
  scheduled_for: Timestamp | null;
  /**
   * The trace context of the run, as a W3C `traceparent`: what every process that works on the
   * run puts its spans under. Null on an installation that traces nothing.
   */
  trace: string | null;
  created_at: GeneratedTimestamp;
  started_at: Timestamp | null;
  finished_at: Timestamp | null;
}

export interface JobPayload {
  headSha: string | null;
  /** Recipes to evaluate, or "all" for every recipe of the catalog version. */
  recipes: string[] | "all";
}

export type JobStatus = "queued" | "active" | "done" | "dead";

export interface JobTable {
  id: Generated<number>;
  run_id: number;
  repository_id: number;
  connection_id: string;
  needs_content: boolean;
  payload: Json<JobPayload>;
  status: Generated<JobStatus>;
  attempts: Generated<number>;
  available_at: GeneratedTimestamp;
  leased_until: Timestamp | null;
  worker_id: string | null;
  last_error: string | null;
  result: Json<Record<string, unknown>> | null;
  created_at: GeneratedTimestamp;
  started_at: Timestamp | null;
  finished_at: Timestamp | null;
}

export interface ResultStateTable {
  repository_id: number;
  recipe_id: string;
  /** What the evaluation produced. */
  raw_status: string;
  /** What counts: `exempt` when an active exemption covers a conclusive raw status. */
  effective_status: string;
  /** How the policies apply the recipe here. Null: evaluated only because another recipe depends on it. */
  enforcement: "advisory" | "enforced" | null;
  /** What the result weighs in the score. Null when it is not applied. */
  weight: number | null;
  /** The policy whose entry decided. */
  policy: string | null;
  /** The exemption that makes it `exempt`. */
  exemption_id: string | null;
  fingerprint: string;
  head_sha: string | null;
  recipe_digest: string;
  run_id: number;
  /** Since when the effective status has been what it is. */
  since: Timestamp;
  evaluated_at: Timestamp;
  message: string | null;
  evidence: Json<Array<{ path?: string; line?: number; detail: string }>>;
  evidence_truncated: Generated<boolean>;
  blocked_by: Json<string[]> | null;
  error: Json<{ kind: string; message: string }> | null;
}

export interface ResultTransitionTable {
  id: Generated<number>;
  repository_id: number;
  recipe_id: string;
  from_status: string | null;
  to_status: string;
  run_id: number;
  head_sha: string | null;
  recipe_digest: string;
  at: Timestamp;
  /** What changed the status when it was not an evaluation: an exemption beginning or ending, a pair retired. */
  cause: string | null;
}

export type StatusCountsRecord = Record<"pass" | "fail" | "not_applicable" | "blocked" | "exempt" | "error", number>;

export interface RepositoryScoreTable {
  repository_id: number;
  /** Null: unscored — nothing enforced has passed or failed. */
  score: number | null;
  grade: string | null;
  capped: Generated<boolean>;
  passed_weight: Generated<number>;
  failed_weight: Generated<number>;
  critical_failures: Generated<number>;
  enforced: GeneratedJson<StatusCountsRecord>;
  advisory: GeneratedJson<StatusCountsRecord>;
  /** Names of the policies that match the repository, lowest priority first. */
  policies: GeneratedJson<string[]>;
  /** Everything the derived columns were computed from, except the raw results themselves. */
  governance_key: string | null;
  /** Set when a result of the repository was written; cleared when its statuses and score were derived again. */
  dirty: Generated<boolean>;
  run_id: number | null;
  computed_at: Timestamp | null;
}

export interface ExemptionTable {
  id: string;
  recipe_id: string;
  repos: Json<Exemption["repos"]>;
  reason: string;
  ticket: string | null;
  /** `YYYY-MM-DD`; its last day. */
  expires: string | null;
  permanent: boolean;
  file: string | null;
  first_catalog_version_id: number;
  first_commit: string | null;
  /** Who approved it, as far as the server can know. */
  approved_by: string | null;
  first_seen_at: GeneratedTimestamp;
  last_catalog_version_id: number;
  removed_catalog_version_id: number | null;
  removed_at: Timestamp | null;
}

export type FindingCloseReason = "fixed" | "exempted" | "not_applicable" | "not_applied" | "out_of_scope";

export interface FindingTable {
  id: Generated<number>;
  repository_id: number;
  recipe_id: string;
  enforcement: "advisory" | "enforced";
  /** It opened on a pair whose previous finding had been fixed. */
  regression: Generated<boolean>;
  opened_at: Timestamp;
  opened_run_id: number | null;
  closed_at: Timestamp | null;
  closed_run_id: number | null;
  close_reason: FindingCloseReason | null;
  /** M3: a pull request for it was closed without merging; none is opened by itself before then. */
  declined_until: Timestamp | null;
  /** M3: it closed as fixed after this pull request of the engine's was merged. */
  fixed_by_attempt_id: number | null;
}

/**
 * The life of a fix. The first five are under way; the rest are ends, and an attempt that
 * reached one never leaves it.
 *
 * - `requested`: asked for; a worker has not taken it yet.
 * - `generating`: a worker is evaluating the check and running the fix.
 * - `verified`: the change set is stored; it waits to be delivered.
 * - `delivering`: the remediator is making the requests.
 * - `open`: its pull request is open.
 * - `merged`, `declined`: what people decided.
 * - `obsolete`: the engine closed the pull request because the finding went away otherwise.
 * - `rejected`: the fix was discarded — it threw, was invalid or too large, or did not fix.
 * - `not_needed`: the recipe was not failing any more.
 * - `failed`: it could not be generated or delivered, for a reason that is not the fix's own.
 * - `abandoned`: the branch or the repository is gone.
 * - `dry_run`: verified and, as asked, not delivered.
 */
export const FIX_STATES = [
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
export type FixState = (typeof FIX_STATES)[number];
export const LIVE_FIX_STATES: readonly FixState[] = ["requested", "generating", "verified", "delivering", "open"];

/** One file of a stored change set: what it ends as, and the mode it is written with. */
export interface StoredChange {
  path: string;
  /** Null: the file is removed. */
  content: string | null;
  mode: "100644" | "100755";
  action: "create" | "modify" | "delete";
}

/** M3: one row per fix asked for. Never deleted; the content of its change set is, after a while. */
export interface FixAttemptTable {
  id: Generated<number>;
  repository_id: number;
  recipe_id: string;
  connection_id: string;
  /** The finding it was asked for. */
  finding_id: number | null;
  /** Who or what asked: `user:<login>`, `token:<name>`, `policy:<name>`, `campaign:<id>`. */
  requested_by: string;
  origin: "person" | "auto" | "campaign";
  campaign_id: number | null;
  /** Stop at the verified change set: show the change, deliver nothing. */
  preview_only: Generated<boolean>;
  /** A person asked although a cool-down was running. */
  override_cooldown: Generated<boolean>;
  /** The run that carries it now. */
  run_id: number | null;
  catalog_version_id: number | null;
  state: FixState;
  /** Why it is in the state it is in. */
  reason: string | null;
  recipe_digest: string | null;
  /** What the fix was generated from — the recipe, what it depends on and its parameters here. A fix with another basis is another fix. */
  fix_basis: string | null;
  /**
   * The run the fix was first asked in. `run_id` moves on — to the run that learns its pull
   * request was merged, or that has it generated again — and this does not: what a run opened
   * is counted by it.
   */
  first_run_id: number | null;
  recipe_version: string | null;
  /** The commit the fix was verified on, and the pull request's branch starts at. */
  base_sha: string | null;
  /** The hash of the change set's net effect. Kept for good. */
  change_set_hash: string | null;
  change_set: Json<{ files: StoredChange[] }> | null;
  diff: string | null;
  /** The fix's own title and body, as the recipe gave them. */
  title: string | null;
  body: string | null;
  stats: Json<{ files: number; bytes: number; created: number; modified: number; deleted: number }> | null;
  /** What was wrong, as the check said when the fix was generated. */
  finding_message: string | null;
  finding_evidence: Json<Array<{ path?: string; line?: number; detail: string }>> | null;
  branch: string | null;
  pr_number: number | null;
  pr_url: string | null;
  /** The provider's own identifier of the pull request, for reading many at once. */
  pr_id: string | null;
  /** The last commit the engine put on the branch. */
  pushed_sha: string | null;
  /** The hash of the change set that is on the branch now. */
  delivered_hash: string | null;
  /** A person's commits are on the branch: the engine never moves it again. */
  taken_over: Generated<boolean>;
  /** For a merged attempt: whether the finding closed afterwards (`fixed`) or the recipe still failed (`none`). */
  effect: "fixed" | "none" | null;
  /** How often a worker started on it. */
  attempts: Generated<number>;
  /** When a worker may take it. Null: not released yet. */
  available_at: Timestamp | null;
  worker_id: string | null;
  leased_until: Timestamp | null;
  /** How often delivery was tried. */
  delivery_attempts: Generated<number>;
  /** When delivery may be tried again. */
  deliver_after: Timestamp | null;
  requested_at: GeneratedTimestamp;
  generated_at: Timestamp | null;
  /** When its pull request was opened. */
  opened_at: Timestamp | null;
  /** When the branch was last moved. */
  pushed_at: Timestamp | null;
  /** When the pull request's state was last read. */
  checked_at: Timestamp | null;
  merged_at: Timestamp | null;
  closed_at: Timestamp | null;
  ended_at: Timestamp | null;
}

/** M3: every change of state of a fix, with its cause. */
export interface FixEventTable {
  id: Generated<number>;
  attempt_id: number;
  at: GeneratedTimestamp;
  from_state: FixState | null;
  to_state: FixState;
  cause: string;
  detail: Json<Record<string, unknown>> | null;
}

/**
 * M3: what an operator switched: `paused` for everything, `recipe:<id>` for the auto mode of one
 * recipe. A row that exists is a switch that is set.
 */
export interface RemediationSwitchTable {
  name: string;
  set_by: string;
  set_at: GeneratedTimestamp;
  reason: string | null;
  detail: GeneratedJson<Record<string, unknown>>;
}

/** M3: work the scheduler asks of the remediator, which alone talks to the provider about pull requests. */
export interface RemediationTaskTable {
  id: Generated<number>;
  run_id: number | null;
  kind: "reconcile";
  scope: GeneratedJson<{ repositoryId?: number; recipeId?: string }>;
  status: Generated<"queued" | "active" | "done" | "failed">;
  result: Json<Record<string, unknown>> | null;
  error: string | null;
  created_at: GeneratedTimestamp;
  finished_at: Timestamp | null;
}

/** What happened to findings on one day, and how old the open ones were at its end. All additive. */
export interface FindingMetrics {
  open: number;
  opened: number;
  fixed: number;
  regressions: number;
  /** Seconds from opening to fixing, summed over `fixed`: the mean is this divided by `fixed`. */
  resolveSeconds: number;
  /** Open findings by age in days: up to 7, up to 30, up to 90, older. */
  ages: [number, number, number, number];
  exempt: number;
  /** Days the exempt results have been exempt, summed over `exempt`. */
  exemptDays: number;
  /** M3: what happened to pull requests of the engine's. Absent in snapshots written before there were any. */
  fixes?: FixFigures;
}

/**
 * Pull requests of the engine's, for a day and a set of repositories or a recipe. Whether a
 * finding was enforced does not matter here: a fix is proposed for an advisory failure too.
 */
export interface FixFigures {
  /** Opened on the day. */
  opened: number;
  /** Merged on the day. */
  merged: number;
  /** Closed without merging, by somebody else than the engine, on the day. */
  declined: number;
  /** Open when the snapshot was written. */
  open: number;
  /** Seconds from opening to merging, summed over `merged`. */
  mergeSeconds: number;
  /** Enforced findings that closed as fixed on the day after a pull request of the engine's was merged: a part of `fixed`. */
  fixedByPullRequest: number;
}

/** M3: a recipe's fix, rolled out to the repositories a selector covers, so many a run. */
export interface CampaignTable {
  id: Generated<number>;
  recipe_id: string;
  name: string | null;
  /** The selector of policies. Empty: every repository the recipe is applied to. */
  selector: GeneratedJson<{ attributes?: Record<string, unknown>; exclude?: Array<{ repo: string }> }>;
  /** New pull requests per run. */
  rate: number;
  state: "active" | "paused" | "completed" | "cancelled";
  created_by: string;
  created_at: GeneratedTimestamp;
  /** When and by whom its state was last changed, and why. */
  changed_by: string | null;
  changed_at: Timestamp | null;
  reason: string | null;
  ended_at: Timestamp | null;
}

/** M3: a recipe from a ref of the control repo, tried across the estate without recording anything where results live. */
export interface PreviewTable {
  id: Generated<number>;
  recipe_id: string;
  ref: string;
  commit: string | null;
  catalog_version_id: number | null;
  run_id: number | null;
  requested_by: string;
  options: GeneratedJson<{
    sample?: number;
    selector?: { attributes?: Record<string, unknown>; exclude?: Array<{ repo: string }> };
    /** On how many of the failures the recipe's fix is tried. */
    fixes?: number;
  }>;
  status: "pending" | "running" | "completed" | "failed";
  error: string | null;
  report: Json<Record<string, unknown>> | null;
  created_at: GeneratedTimestamp;
  finished_at: Timestamp | null;
}

export interface PreviewResultTable {
  preview_id: number;
  repository_id: number;
  recipe_id: string;
  status: string;
  message: string | null;
  /** What is stored for the pair now, as evaluated. Null: nothing is. */
  previous_status: string | null;
  /** For the previewed recipe, when fixes were asked about: whether its fix verified here. Null: not tried. */
  fix_verified: boolean | null;
  fix_reason: string | null;
}

export interface RepoScoreDailyTable {
  /** `YYYY-MM-DD` in the schedule's time zone. */
  day: string;
  repository_id: number;
  score: number | null;
  grade: string | null;
  passed_weight: number;
  failed_weight: number;
  failing: number;
  advisory_failing: number;
  metrics: Json<FindingMetrics>;
}

export interface RollupDailyTable {
  day: string;
  dimension: string;
  value: string;
  /** The mean of the scores of the scored repositories. */
  score: number | null;
  repositories: number;
  unscored: number;
  grades: Json<Record<string, number>>;
  metrics: Json<FindingMetrics>;
}

export interface RecipeDailyTable {
  day: string;
  recipe_id: string;
  enforced: Json<StatusCountsRecord>;
  advisory: Json<StatusCountsRecord>;
  /** Passing ÷ (passing + failing) where it is applied, enforced or advisory. Null when neither occurs. */
  compliance: number | null;
  metrics: Json<FindingMetrics>;
}

export interface AnnotationTable {
  id: Generated<number>;
  /** What makes it the same annotation if it is written again. */
  key: string;
  day: string;
  catalog_version_id: number | null;
  kind: string;
  subject: string;
  detail: Json<Record<string, unknown>>;
  created_at: GeneratedTimestamp;
}

export interface EvaluationTable {
  id: Generated<number>;
  run_id: number;
  job_id: number | null;
  repository_id: number;
  recipe_id: string;
  status: string;
  fingerprint: string;
  head_sha: string | null;
  recipe_digest: string;
  duration_ms: number;
  message: string | null;
  error: Json<{ kind: string; message: string }> | null;
  logs: Json<Array<{ level: string; message: string; fields?: Record<string, unknown> }>> | null;
  /** True when a result that would have been carried forward came out differently. */
  inconsistent: Generated<boolean>;
  created_at: GeneratedTimestamp;
}

export interface RunRecipeStatTable {
  run_id: number;
  recipe_id: string;
  evaluated: Generated<number>;
  errors: Generated<number>;
  suspended_at: Timestamp | null;
}

/** M2: an API token made in the UI. The token itself is never stored: only its hash. */
export interface ApiTokenTable {
  id: Generated<number>;
  name: string;
  token_hash: string;
  /** The last characters of the token, so that its owner can tell which one a row is. */
  hint: string;
  permissions: Json<string[]>;
  created_by: string;
  created_at: GeneratedTimestamp;
  expires_at: Timestamp;
  last_used_at: Timestamp | null;
  revoked_at: Timestamp | null;
  revoked_by: string | null;
}

/**
 * Work on the data that follows a migration and may take long: where it is, so that it can be
 * taken up again where it stopped, and when it was done, so that it is not done twice.
 */
export interface BackfillTable {
  name: string;
  state: Json<Record<string, unknown>>;
  started_at: GeneratedTimestamp;
  finished_at: Timestamp | null;
}

export interface AuditLogTable {
  id: Generated<number>;
  at: GeneratedTimestamp;
  actor: string;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  detail: Json<Record<string, unknown>> | null;
}

export interface WorkerTable {
  id: string;
  hostname: string;
  version: string;
  isolation: string;
  concurrency: number;
  active_jobs: number;
  started_at: Timestamp;
  last_seen_at: Timestamp;
}

export interface LeaseTable {
  name: string;
  holder: string;
  expires_at: Timestamp;
}

/**
 * Someone signed in. The row is found by the hash of what the browser's cookie holds: whoever
 * reads this table cannot use it to become anyone.
 */
export interface SessionTable {
  id_hash: string;
  /** How they came in: `github`, or `token` for an API token typed into the sign-in page. */
  provider: string;
  subject_kind: "user" | "token";
  subject_id: string;
  login: string;
  name: string | null;
  email: string | null;
  avatar_url: string | null;
  groups: GeneratedJson<string[]>;
  /** Null: whatever the access policy allows. */
  permissions: Json<string[]> | null;
  /**
   * For a session opened with an API token: the hash of that token, so that the session ends
   * when the token is taken out of the configuration or replaced.
   */
  credential_hash: string | null;
  created_at: GeneratedTimestamp;
  last_seen_at: GeneratedTimestamp;
  /** The absolute end, whatever the activity. */
  expires_at: Timestamp;
}

export interface Database {
  connection: ConnectionTable;
  repository: RepositoryTable;
  catalog_version: CatalogVersionTable;
  recipe: RecipeTable;
  recipe_version: RecipeVersionTable;
  catalog_recipe: CatalogRecipeTable;
  run: RunTable;
  job: JobTable;
  result_state: ResultStateTable;
  result_transition: ResultTransitionTable;
  evaluation: EvaluationTable;
  run_recipe_stat: RunRecipeStatTable;
  audit_log: AuditLogTable;
  worker: WorkerTable;
  lease: LeaseTable;
  repository_score: RepositoryScoreTable;
  exemption: ExemptionTable;
  finding: FindingTable;
  repo_score_daily: RepoScoreDailyTable;
  rollup_daily: RollupDailyTable;
  recipe_daily: RecipeDailyTable;
  annotation: AnnotationTable;
  session: SessionTable;
  api_token: ApiTokenTable;
  backfill: BackfillTable;
  fix_attempt: FixAttemptTable;
  fix_event: FixEventTable;
  remediation_switch: RemediationSwitchTable;
  remediation_task: RemediationTaskTable;
  campaign: CampaignTable;
  preview: PreviewTable;
  preview_result: PreviewResultTable;
}

/**
 * Migrations, in order. Forward-only: one that has been released is never edited, and a change
 * to the schema is a new entry. Each is written to be safe while the previous version of the
 * server is still running against the same database.
 */
export const MIGRATIONS: Record<string, Migration> = {
  "0001_initial": {
    async up(db: Kysely<unknown>) {
      await sql`
        create table connection (
          id text primary key,
          provider text not null,
          organization text not null,
          api_url text,
          directory jsonb,
          directory_hash text,
          directory_synced_at timestamptz,
          rate_limits jsonb not null default '{}',
          paused_until timestamptz,
          last_synced_at timestamptz,
          last_sync_error text,
          removed_at timestamptz,
          created_at timestamptz not null default now()
        )`.execute(db);

      await sql`
        create table repository (
          id serial primary key,
          connection_id text not null references connection (id),
          provider_id text not null,
          name text not null,
          full_name text not null,
          url text not null,
          default_branch text,
          head_sha text,
          visibility text not null,
          archived boolean not null,
          disabled boolean not null,
          empty boolean not null,
          fork boolean not null,
          topics jsonb not null,
          languages jsonb not null,
          attributes jsonb not null,
          settings jsonb not null,
          settings_hash text not null,
          descriptor_hash text not null,
          in_scope boolean not null,
          excluded_reason text,
          provider_created_at timestamptz,
          pushed_at timestamptz,
          first_seen_at timestamptz not null default now(),
          last_seen_at timestamptz not null,
          deleted_at timestamptz,
          unique (connection_id, provider_id)
        )`.execute(db);
      await sql`create index repository_full_name on repository (full_name)`.execute(db);
      await sql`create index repository_attributes on repository using gin (attributes jsonb_path_ops)`.execute(db);

      await sql`
        create table catalog_version (
          id serial primary key,
          source_key text not null unique,
          control_commit text,
          digest text not null,
          config jsonb not null,
          issues jsonb not null default '[]',
          engine_version text not null,
          created_at timestamptz not null default now()
        )`.execute(db);
      await sql`
        create table recipe (
          id text primary key,
          title text not null,
          severity text not null,
          category text,
          first_seen_at timestamptz not null default now(),
          last_catalog_version_id integer not null references catalog_version (id)
        )`.execute(db);
      await sql`
        create table recipe_version (
          digest text primary key,
          recipe_id text not null,
          version text not null,
          kind text not null,
          origin text not null,
          file text,
          manifest jsonb not null,
          source text,
          created_at timestamptz not null default now()
        )`.execute(db);
      await sql`
        create table catalog_recipe (
          catalog_version_id integer not null references catalog_version (id),
          recipe_id text not null,
          digest text not null references recipe_version (digest),
          primary key (catalog_version_id, recipe_id)
        )`.execute(db);

      await sql`
        create table run (
          id serial primary key,
          kind text not null,
          status text not null,
          trigger text not null,
          requested_by text,
          params jsonb not null default '{}',
          catalog_version_id integer references catalog_version (id),
          stage text,
          stages jsonb not null default '{}',
          health jsonb not null default '{}',
          clock timestamptz,
          error text,
          scheduled_for timestamptz,
          created_at timestamptz not null default now(),
          started_at timestamptz,
          finished_at timestamptz
        )`.execute(db);
      await sql`create index run_open on run (id) where status in ('pending', 'running')`.execute(db);
      // One run per scheduled moment, whoever creates it.
      await sql`create unique index run_scheduled on run (scheduled_for) where trigger = 'schedule'`.execute(db);

      await sql`
        create table job (
          id bigserial primary key,
          run_id integer not null references run (id),
          repository_id integer not null references repository (id),
          connection_id text not null references connection (id),
          needs_content boolean not null,
          payload jsonb not null,
          status text not null default 'queued',
          attempts integer not null default 0,
          available_at timestamptz not null default now(),
          leased_until timestamptz,
          worker_id text,
          last_error text,
          result jsonb,
          created_at timestamptz not null default now(),
          started_at timestamptz,
          finished_at timestamptz,
          unique (run_id, repository_id)
        )`.execute(db);
      await sql`create index job_open on job (available_at, id) where status in ('queued', 'active')`.execute(db);
      await sql`create index job_run on job (run_id, status)`.execute(db);

      await sql`
        create table result_state (
          repository_id integer not null references repository (id),
          recipe_id text not null,
          raw_status text not null,
          effective_status text not null,
          fingerprint text not null,
          head_sha text,
          recipe_digest text not null,
          run_id integer not null references run (id),
          since timestamptz not null,
          evaluated_at timestamptz not null,
          message text,
          evidence jsonb not null default '[]',
          evidence_truncated boolean not null default false,
          blocked_by jsonb,
          error jsonb,
          primary key (repository_id, recipe_id)
        )`.execute(db);
      await sql`create index result_state_recipe on result_state (recipe_id, effective_status)`.execute(db);

      await sql`
        create table result_transition (
          id bigserial primary key,
          repository_id integer not null references repository (id),
          recipe_id text not null,
          from_status text,
          to_status text not null,
          run_id integer not null references run (id),
          head_sha text,
          recipe_digest text not null,
          at timestamptz not null
        )`.execute(db);
      await sql`create index result_transition_pair on result_transition (repository_id, recipe_id, at)`.execute(db);
      await sql`create index result_transition_at on result_transition (at)`.execute(db);

      await sql`
        create table evaluation (
          id bigserial primary key,
          run_id integer not null references run (id),
          job_id bigint,
          repository_id integer not null references repository (id),
          recipe_id text not null,
          status text not null,
          fingerprint text not null,
          head_sha text,
          recipe_digest text not null,
          duration_ms integer not null,
          message text,
          error jsonb,
          logs jsonb,
          inconsistent boolean not null default false,
          created_at timestamptz not null default now()
        )`.execute(db);
      await sql`create index evaluation_pair on evaluation (repository_id, recipe_id, id)`.execute(db);
      await sql`create index evaluation_created on evaluation (created_at)`.execute(db);
      await sql`create index evaluation_run on evaluation (run_id, recipe_id)`.execute(db);

      await sql`
        create table run_recipe_stat (
          run_id integer not null references run (id),
          recipe_id text not null,
          evaluated integer not null default 0,
          errors integer not null default 0,
          suspended_at timestamptz,
          primary key (run_id, recipe_id)
        )`.execute(db);

      await sql`
        create table audit_log (
          id bigserial primary key,
          at timestamptz not null default now(),
          actor text not null,
          action text not null,
          resource_type text,
          resource_id text,
          detail jsonb
        )`.execute(db);
      await sql`create index audit_log_at on audit_log (at)`.execute(db);

      await sql`
        create table worker (
          id text primary key,
          hostname text not null,
          version text not null,
          isolation text not null,
          concurrency integer not null,
          active_jobs integer not null,
          started_at timestamptz not null,
          last_seen_at timestamptz not null
        )`.execute(db);

      await sql`
        create table lease (
          name text primary key,
          holder text not null,
          expires_at timestamptz not null
        )`.execute(db);
    },
  },

  /**
   * M2: policies and exemptions in the catalog version, what they make of each result, findings,
   * stored scores and the daily snapshots. Every new column is nullable or has a default, so the
   * previous version of the server keeps working while this one is rolled out.
   */
  "0002_governance": {
    async up(db: Kysely<unknown>) {
      await sql`alter table catalog_version add column governance jsonb`.execute(db);
      await sql`alter table repository add column owners jsonb not null default '[]'`.execute(db);

      await sql`
        alter table result_state
          add column enforcement text,
          add column weight double precision,
          add column policy text,
          add column exemption_id text`.execute(db);
      await sql`create index result_state_exempt on result_state (repository_id) where effective_status = 'exempt'`.execute(db);
      await sql`alter table result_transition add column cause text`.execute(db);

      await sql`
        create table repository_score (
          repository_id integer primary key references repository (id),
          score double precision,
          grade text,
          capped boolean not null default false,
          passed_weight double precision not null default 0,
          failed_weight double precision not null default 0,
          critical_failures integer not null default 0,
          enforced jsonb not null default '{}',
          advisory jsonb not null default '{}',
          policies jsonb not null default '[]',
          governance_key text,
          dirty boolean not null default true,
          run_id integer,
          computed_at timestamptz
        )`.execute(db);
      await sql`create index repository_score_score on repository_score (score)`.execute(db);

      await sql`
        create table exemption (
          id text primary key,
          recipe_id text not null,
          repos jsonb not null,
          reason text not null,
          ticket text,
          expires text,
          permanent boolean not null,
          file text,
          first_catalog_version_id integer not null references catalog_version (id),
          first_commit text,
          approved_by text,
          first_seen_at timestamptz not null default now(),
          last_catalog_version_id integer not null references catalog_version (id),
          removed_catalog_version_id integer references catalog_version (id),
          removed_at timestamptz
        )`.execute(db);

      await sql`
        create table finding (
          id bigserial primary key,
          repository_id integer not null references repository (id),
          recipe_id text not null,
          enforcement text not null,
          regression boolean not null default false,
          opened_at timestamptz not null,
          opened_run_id integer,
          closed_at timestamptz,
          closed_run_id integer,
          close_reason text
        )`.execute(db);
      // At most one open finding per pair.
      await sql`create unique index finding_open on finding (repository_id, recipe_id) where closed_at is null`.execute(db);
      await sql`create index finding_pair on finding (repository_id, recipe_id, id)`.execute(db);
      await sql`create index finding_recipe on finding (recipe_id) where closed_at is null`.execute(db);
      await sql`create index finding_opened on finding (opened_at)`.execute(db);
      await sql`create index finding_closed on finding (closed_at) where closed_at is not null`.execute(db);

      await sql`
        create table repo_score_daily (
          day date not null,
          repository_id integer not null,
          score double precision,
          grade text,
          passed_weight double precision not null,
          failed_weight double precision not null,
          failing integer not null,
          advisory_failing integer not null,
          metrics jsonb not null,
          primary key (repository_id, day)
        )`.execute(db);
      await sql`create index repo_score_daily_day on repo_score_daily (day)`.execute(db);

      await sql`
        create table rollup_daily (
          day date not null,
          dimension text not null,
          value text not null,
          score double precision,
          repositories integer not null,
          unscored integer not null,
          grades jsonb not null,
          metrics jsonb not null,
          primary key (dimension, value, day)
        )`.execute(db);
      await sql`create index rollup_daily_day on rollup_daily (day)`.execute(db);

      await sql`
        create table recipe_daily (
          day date not null,
          recipe_id text not null,
          enforced jsonb not null,
          advisory jsonb not null,
          compliance double precision,
          metrics jsonb not null,
          primary key (recipe_id, day)
        )`.execute(db);
      await sql`create index recipe_daily_day on recipe_daily (day)`.execute(db);

      await sql`
        create table annotation (
          id bigserial primary key,
          key text not null unique,
          day date not null,
          catalog_version_id integer,
          kind text not null,
          subject text not null,
          detail jsonb not null default '{}',
          created_at timestamptz not null default now()
        )`.execute(db);
      await sql`create index annotation_day on annotation (day)`.execute(db);
    },
  },

  /** M2: sign-in. One row per signed-in browser; nothing of the provider's credentials. */
  "0003_sessions": {
    async up(db: Kysely<unknown>) {
      await sql`
        create table session (
          id_hash text primary key,
          provider text not null,
          subject_kind text not null,
          subject_id text not null,
          login text not null,
          name text,
          email text,
          avatar_url text,
          groups jsonb not null default '[]',
          permissions jsonb,
          credential_hash text,
          created_at timestamptz not null default now(),
          last_seen_at timestamptz not null default now(),
          expires_at timestamptz not null
        )`.execute(db);
      await sql`create index session_expires on session (expires_at)`.execute(db);
      await sql`create index session_subject on session (subject_id)`.execute(db);
    },
  },

  /** M2: API tokens made in the UI, kept as hashes. */
  "0004_tokens": {
    async up(db: Kysely<unknown>) {
      await sql`
        create table api_token (
          id bigserial primary key,
          name text not null,
          token_hash text not null unique,
          hint text not null,
          permissions jsonb not null,
          created_by text not null,
          created_at timestamptz not null default now(),
          expires_at timestamptz not null,
          last_used_at timestamptz,
          revoked_at timestamptz,
          revoked_by text
        )`.execute(db);
    },
  },

  /** M2: the key in the address of a repository's score badge. Random, so every row gets its own. */
  "0005_badges": {
    async up(db: Kysely<unknown>) {
      await sql`alter table repository add column badge_key text not null default replace(gen_random_uuid()::text, '-', '')`.execute(db);
      await sql`create unique index repository_badge_key on repository (badge_key)`.execute(db);
    },
  },

  /** M2: where the work that fills in the history of an M1 installation stands. */
  "0006_backfill": {
    async up(db: Kysely<unknown>) {
      await sql`
        create table backfill (
          name text primary key,
          state jsonb not null default '{}',
          started_at timestamptz not null default now(),
          finished_at timestamptz
        )`.execute(db);
    },
  },

  /**
   * M3: remediation. Whether a connection may be written to, the record of every fix, what an
   * operator switched, and what the scheduler asks of the remediator. Every new column is
   * nullable or has a default: the previous version of the server keeps working, and an
   * installation that changes nothing stays read-only.
   */
  "0007_remediation": {
    async up(db: Kysely<unknown>) {
      await sql`
        alter table connection
          add column mode text not null default 'read-only',
          add column allow_workflows boolean not null default false,
          add column write_access jsonb`.execute(db);
      await sql`alter table catalog_version add column templates jsonb`.execute(db);
      await sql`
        alter table finding
          add column declined_until timestamptz,
          add column fixed_by_attempt_id bigint`.execute(db);

      await sql`
        create table fix_attempt (
          id bigserial primary key,
          repository_id integer not null references repository (id),
          recipe_id text not null,
          connection_id text not null references connection (id),
          finding_id bigint,
          requested_by text not null,
          origin text not null,
          campaign_id bigint,
          preview_only boolean not null default false,
          override_cooldown boolean not null default false,
          run_id integer,
          catalog_version_id integer,
          state text not null,
          reason text,
          recipe_digest text,
          recipe_version text,
          base_sha text,
          change_set_hash text,
          change_set jsonb,
          diff text,
          title text,
          body text,
          stats jsonb,
          finding_message text,
          finding_evidence jsonb,
          branch text,
          pr_number integer,
          pr_url text,
          pr_id text,
          pushed_sha text,
          delivered_hash text,
          taken_over boolean not null default false,
          effect text,
          attempts integer not null default 0,
          available_at timestamptz,
          worker_id text,
          leased_until timestamptz,
          delivery_attempts integer not null default 0,
          deliver_after timestamptz,
          requested_at timestamptz not null default now(),
          generated_at timestamptz,
          opened_at timestamptz,
          pushed_at timestamptz,
          checked_at timestamptz,
          merged_at timestamptz,
          closed_at timestamptz,
          ended_at timestamptz
        )`.execute(db);
      // At most one fix under way per pair, whoever asks and however often.
      await sql`create unique index fix_attempt_live on fix_attempt (repository_id, recipe_id) where ended_at is null`.execute(db);
      await sql`create index fix_attempt_pair on fix_attempt (repository_id, recipe_id, id)`.execute(db);
      await sql`create index fix_attempt_recipe on fix_attempt (recipe_id, state)`.execute(db);
      await sql`create index fix_attempt_state on fix_attempt (state) where ended_at is null`.execute(db);
      await sql`create index fix_attempt_run on fix_attempt (run_id)`.execute(db);
      await sql`create index fix_attempt_ended on fix_attempt (ended_at) where ended_at is not null`.execute(db);

      await sql`
        create table fix_event (
          id bigserial primary key,
          attempt_id bigint not null references fix_attempt (id),
          at timestamptz not null default now(),
          from_state text,
          to_state text not null,
          cause text not null,
          detail jsonb
        )`.execute(db);
      await sql`create index fix_event_attempt on fix_event (attempt_id, id)`.execute(db);

      await sql`
        create table remediation_switch (
          name text primary key,
          set_by text not null,
          set_at timestamptz not null default now(),
          reason text,
          detail jsonb not null default '{}'
        )`.execute(db);

      await sql`
        create table remediation_task (
          id bigserial primary key,
          run_id integer,
          kind text not null,
          scope jsonb not null default '{}',
          status text not null default 'queued',
          result jsonb,
          error text,
          created_at timestamptz not null default now(),
          finished_at timestamptz
        )`.execute(db);
      await sql`create index remediation_task_open on remediation_task (id) where status in ('queued', 'active')`.execute(db);
    },
  },

  // Campaigns, previews, and what a fix was generated from. Fix figures need no column: they
  // are part of the metrics every daily snapshot carries.
  "0008_campaigns_and_previews": {
    async up(db: Kysely<unknown>) {
      await sql`alter table fix_attempt add column fix_basis text`.execute(db);
      await sql`alter table fix_attempt add column first_run_id integer`.execute(db);
      await sql`create index fix_attempt_first_run on fix_attempt (first_run_id) where first_run_id is not null`.execute(db);
      await sql`alter table catalog_version add column preview boolean not null default false`.execute(db);
      await sql`create index fix_attempt_campaign on fix_attempt (campaign_id) where campaign_id is not null`.execute(db);
      await sql`
        create table campaign (
          id bigserial primary key,
          recipe_id text not null,
          name text,
          selector jsonb not null default '{}',
          rate integer not null,
          state text not null default 'active',
          created_by text not null,
          created_at timestamptz not null default now(),
          changed_by text,
          changed_at timestamptz,
          reason text,
          ended_at timestamptz
        )`.execute(db);
      await sql`create index campaign_state on campaign (state, id)`.execute(db);

      await sql`
        create table preview (
          id bigserial primary key,
          recipe_id text not null,
          ref text not null,
          commit text,
          catalog_version_id integer,
          run_id integer,
          requested_by text not null,
          options jsonb not null default '{}',
          status text not null default 'pending',
          error text,
          report jsonb,
          created_at timestamptz not null default now(),
          finished_at timestamptz
        )`.execute(db);
      await sql`
        create table preview_result (
          preview_id bigint not null references preview (id) on delete cascade,
          repository_id integer not null,
          recipe_id text not null,
          status text not null,
          message text,
          previous_status text,
          fix_verified boolean,
          fix_reason text,
          primary key (preview_id, repository_id, recipe_id)
        )`.execute(db);
    },
  },

  /**
   * Recipes from packages: where a recipe came from is a fact about a catalog version, and a
   * package's recipe carries the package and the version that was installed.
   */
  "0009_recipe_packages": {
    async up(db: Kysely<unknown>) {
      await sql`alter table catalog_recipe add column origin text, add column package text, add column package_version text`.execute(db);
    },
  },

  /**
   * Traces: a run carries its trace context, so that the scheduler that drives it, the workers
   * that evaluate its jobs and the remediator that delivers its fixes all write to one trace.
   * A job and a fix name their run, and need no context of their own.
   */
  "0010_run_trace": {
    async up(db: Kysely<unknown>) {
      await sql`alter table run add column trace text`.execute(db);
    },
  },
  // Azure DevOps: a connection there is an organization and one project of it.
  "0011_connection_project": {
    async up(db: Kysely<unknown>) {
      await sql`alter table connection add column project text`.execute(db);
    },
  },
  // The pace of downloads is a connection's own, as the control repo writes it.
  "0012_connection_pace": {
    async up(db: Kysely<unknown>) {
      await sql`alter table connection add column pace_per_minute integer`.execute(db);
    },
  },
};
