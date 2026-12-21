/** What the API answers with — the fields the UI reads. The contract itself is the server's OpenAPI document. */

export type Grade = "A" | "B" | "C" | "D" | "F";
export type Status = "pass" | "fail" | "not_applicable" | "blocked" | "exempt" | "error";
export type Enforcement = "advisory" | "enforced";
export type Counts = Record<Status, number>;

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface SessionInfo {
  subject: { kind: "user" | "token"; id: string; login: string; name: string | null; email: string | null; groups: string[] };
  provider: string;
  permissions: string[];
  session: { startedAt: string; expiresAt: string; idleMinutes: number } | null;
}

export interface ApiToken {
  id: number;
  name: string;
  hint: string;
  permissions: string[];
  state: "active" | "expired" | "revoked";
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
}

export interface CreatedApiToken extends ApiToken {
  /** The token itself: in the answer that made it, and never again. */
  token: string;
}

export interface SignInMethod {
  id: string;
  label: string;
  kind: "redirect" | "token";
  url?: string;
}

export interface Run {
  id: number;
  kind: "incremental" | "full" | "rescan" | "recipe" | "fix" | "campaign" | "preview";
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  trigger: "schedule" | "api" | "startup";
  requestedBy: string | null;
  params: { repositoryId?: number; recipeId?: string; fixAttemptId?: number; campaignId?: number; previewId?: number };
  catalogVersionId: number | null;
  stage: string | null;
  stages: Record<string, { startedAt: string; finishedAt?: string; detail?: Record<string, unknown> }>;
  health: Record<string, unknown>;
  error: string | null;
  scheduledFor: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface InstallationStatus {
  version: string;
  activeCatalogVersionId: number | null;
  workers: Array<{ id: string; hostname: string; activeJobs: number; lastSeenAt: string }>;
  queue: { queued: number; active: number };
  repositories: { total: number; inScope: number; excluded: Record<string, number> };
  currentRun: Run | null;
  lastFinishedRun: Run | null;
  /** Remediation in short: whether anything can be written, and whether something stops it. */
  remediation: { writable: boolean; paused: boolean; dryRun: boolean };
}

export interface Score {
  score: number | null;
  grade: Grade | null;
  capped: boolean;
  passedWeight: number;
  failedWeight: number;
  criticalFailures: number;
  enforced: Counts;
  advisory: Counts;
  policies: string[];
  computedAt: string;
}

export interface Repository {
  id: number;
  connectionId: string;
  name: string;
  fullName: string;
  url: string;
  defaultBranch: string | null;
  headSha: string | null;
  visibility: string;
  archived: boolean;
  empty: boolean;
  fork: boolean;
  topics: string[];
  attributes: Record<string, string | number | boolean | string[]>;
  inScope: boolean;
  excludedReason: string | null;
  pushedAt: string | null;
  deletedAt: string | null;
  owners: Array<{ kind: "team" | "user"; id: string; name?: string }>;
  score: Score | null;
}

export interface RepositoryDetail extends Repository {
  results: Record<string, number>;
}

export interface Result {
  repositoryId: number;
  repository: string;
  recipeId: string;
  status: Status;
  rawStatus: Status;
  enforcement: Enforcement | null;
  weight: number | null;
  policy: string | null;
  exemptionId: string | null;
  since: string;
  evaluatedAt: string;
  message: string | null;
  evidence: Array<{ path?: string; line?: number; detail: string }>;
  evidenceTruncated: boolean;
  blockedBy: string[] | null;
  error: { kind: string; message: string } | null;
}

export interface RepositoryPolicies {
  matched: string[];
  applied: Array<{ recipeId: string; enforcement: Enforcement; weight: number; policy: string; exemptionId: string | null }>;
  implied: string[];
}

export interface Recipe {
  id: string;
  title: string;
  severity: string;
  category: string | null;
  active: boolean;
  kind: "code" | "yaml" | "standard" | null;
  origin: "standard" | "local" | "package" | null;
  package: { name: string; version: string } | null;
  file: string | null;
  manifest: { version: string; description: string; tags: string[]; docsUrl?: string; dependsOn: string[]; hasFix: boolean } | null;
  latest: { day: string; compliance: number | null; enforced: Counts; advisory: Counts } | null;
}

export interface RecipeDetail extends Recipe {
  results: Record<string, number>;
}

export interface FindingMetrics {
  open: number;
  opened: number;
  fixed: number;
  regressions: number;
  resolveSeconds: number;
  ages: number[];
  exempt: number;
  exemptDays: number;
  fixes: FixFigures;
}

/** What became of the engine's pull requests on a day, for one repository or a group of them. */
export interface FixFigures {
  opened: number;
  merged: number;
  declined: number;
  /** Open at the end of the day. */
  open: number;
  mergeSeconds: number;
  /** Findings that closed as fixed after a pull request of the engine's was merged. */
  fixedByPullRequest: number;
}

export interface RepositoryDay {
  day: string;
  score: number | null;
  grade: string | null;
  failing: number;
  advisoryFailing: number;
}

export interface Rollup {
  day: string;
  dimension: string;
  value: string;
  score: number | null;
  repositories: number;
  unscored: number;
  grades: Record<string, number>;
  metrics: FindingMetrics;
}

export interface RecipeDay {
  day: string;
  recipeId: string;
  enforced: Counts;
  advisory: Counts;
  compliance: number | null;
}

export interface Annotation {
  id: number;
  day: string;
  kind: string;
  subject: string;
  detail: Record<string, unknown>;
}

export interface Movers {
  from: string | null;
  to: string | null;
  risers: Mover[];
  fallers: Mover[];
}
export interface Mover {
  repositoryId: number;
  repository: string;
  from: number;
  to: number;
  delta: number;
}

export interface Finding {
  id: number;
  repositoryId: number;
  repository: string;
  recipeId: string;
  title: string;
  severity: string;
  enforcement: Enforcement;
  regression: boolean;
  openedAt: string;
  closedAt: string | null;
  closeReason: "fixed" | "exempted" | "not_applicable" | "not_applied" | "out_of_scope" | null;
  ageDays: number;
  message: string | null;
}

export interface FindingSummary {
  total: number;
  regressions: number;
  bySeverity: { critical: number; high: number; medium: number; low: number };
  byEnforcement: { enforced: number; advisory: number };
  oldestDays: number | null;
}

export interface Selector {
  attributes?: Record<string, string | number | boolean | Array<string | number | boolean>>;
  exclude?: Array<{ repo: string }>;
}

export interface Exemption {
  id: string;
  recipeId: string;
  repos: string[] | Selector;
  reason: string;
  ticket: string | null;
  expires: string | null;
  permanent: boolean;
  file: string | null;
  state: "active" | "expiring" | "expired" | "permanent" | "removed";
  daysLeft: number | null;
  ageDays: number;
  firstSeenAt: string;
  firstCommit: string | null;
  covered: { results: number; passing: number; failing: number };
}

export interface Evaluation {
  id: number;
  status: Status;
  durationMs: number;
  error: { kind: string; message: string } | null;
  createdAt: string;
}

export interface Connection {
  id: string;
  provider: string;
  organization: string;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  removed: boolean;
}

export interface Attribute {
  name: string;
  values: Array<{ value: string; repositories: number }>;
}

export type FixState =
  | "requested"
  | "generating"
  | "verified"
  | "delivering"
  | "open"
  | "merged"
  | "declined"
  | "obsolete"
  | "rejected"
  | "not_needed"
  | "failed"
  | "abandoned"
  | "dry_run";

/** One attempt to fix one recipe in one repository. */
export interface Fix {
  id: number;
  repositoryId: number;
  repository: string;
  recipeId: string;
  state: FixState;
  reason: string | null;
  origin: "person" | "auto" | "campaign";
  requestedBy: string;
  previewOnly: boolean;
  runId: number | null;
  findingId: number | null;
  baseSha: string | null;
  changeSetHash: string | null;
  title: string | null;
  stats: { files: number; bytes: number; created: number; modified: number; deleted: number } | null;
  branch: string | null;
  pullRequest: { number: number; url: string } | null;
  takenOver: boolean;
  effect: "fixed" | "none" | null;
  diffAvailable: boolean;
  requestedAt: string;
  generatedAt: string | null;
  openedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  endedAt: string | null;
}

export interface FixDiff {
  id: number;
  available: boolean;
  changeSetHash: string | null;
  baseSha: string | null;
  files: Array<{ path: string; action: "create" | "modify" | "delete" }>;
  diff: string;
}

/** Whether a fix can be asked for, for one recipe in one repository, and what is known of earlier ones. */
export interface Fixability {
  repositoryId: number;
  recipeId: string;
  canPropose: boolean;
  canPreview: boolean;
  refusal: { code: string; reason: string } | null;
  declinedUntil: string | null;
  live: Fix | null;
  last: Fix | null;
}

/** Whether the installation may write, where, what stops it, and what the next night would open. */
export interface RemediationStatus {
  remediator: { leader: string | null };
  paused: boolean;
  pausedByConfiguration: boolean;
  pausedByOperator: { by: string; at: string; reason: string | null } | null;
  dryRun: boolean;
  connections: Array<{
    id: string;
    provider: string;
    declared: "read-only" | "read-write";
    mode: "read-only" | "read-write";
    code: string | null;
    reason: string | null;
    missing: string[];
    workflows: boolean;
    checkedAt: string | null;
  }>;
  limits: {
    maxOpenPerRepository: number;
    maxNewPerRun: number;
    maxNewPerRecipePerRun: number;
    declineCooldownDays: number;
    declineThreshold: number;
    declineMinSample: number;
  };
  fixes: Partial<Record<FixState, number>>;
  suspended: SuspendedRecipe[];
  next: {
    candidates: number;
    wouldOpen: number;
    held: { run: number; recipe: number; repository: number; campaignRate: number; stopped: number };
    not: Record<string, number>;
    first: Array<{ repositoryId: number; repository: string; recipeId: string; origin: "auto" | "campaign"; campaignId?: number }>;
  };
  campaigns: { active: number; paused: number };
}

export interface SuspendedRecipe {
  recipeId: string;
  by: string;
  at: string;
  reason: string | null;
  declined?: number;
  decided?: number;
}

export type CampaignState = "active" | "paused" | "completed" | "cancelled";

/** A fix rolled out to many repositories, a number of pull requests per run. */
export interface Campaign {
  id: number;
  recipeId: string;
  name: string | null;
  selector: Selector;
  rate: number;
  state: CampaignState;
  createdBy: string;
  createdAt: string;
  changedBy: string | null;
  changedAt: string | null;
  reason: string | null;
  endedAt: string | null;
  counts: {
    opened: number;
    merged: number;
    declined: number;
    open: number;
    rejected: number;
    other: number;
    underWay: number;
    dryRun: number;
  };
}

export interface CampaignDetail extends Campaign {
  covered: number;
  failing: number;
  remaining: number;
  days: Array<{ day: string; opened: number; merged: number; declined: number; rejected: number }>;
  runId: number | null;
}

/** What a campaign would cover, asked before it begins. */
export interface Coverage {
  recipeId: string;
  covered: number;
  failing: number;
  candidates: number;
}

/** What became of every fix of one recipe. */
export interface RecipeFixes {
  recipeId: string;
  hasFix: boolean;
  byState: Partial<Record<FixState, number>>;
  opened: number;
  merged: number;
  declined: number;
  open: number;
  rejected: number;
  mergeRate: number | null;
  meanSecondsToMerge: number | null;
  fixedByPullRequest: number;
  fixedOtherwise: number;
  lastThirtyDays: { merged: number; declined: number };
  suspended: { by: string; at: string; reason: string | null } | null;
  campaigns: Array<{ id: number; name: string | null; state: CampaignState; rate: number }>;
}
