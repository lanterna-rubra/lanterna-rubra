/**
 * Every metric the server has, declared once. The guide's table is held against this list by a
 * test, and so are the labels: a label is one of `LABELS`, and none of them names a repository,
 * a run, a job, a commit or a person — the number of series must not grow with the estate.
 */
import { type MetricDefinition, type MetricOf, type Registry, SECONDS } from "./registry.ts";

export const PREFIX = "lr_";

/** The label names a metric may have. */
export const LABELS = [
  "role",
  "version",
  "isolation",
  "connection",
  "resource",
  "recipe",
  "stage",
  "step",
  "kind",
  "status",
  "state",
  "outcome",
  "reason",
  "mode",
  "route",
  "method",
  "class",
] as const;
export type Label = (typeof LABELS)[number];

const EVERY = "every role";
const LEADER = "the scheduler that leads";
const SCHEDULER = "scheduler";
const WORKER = "worker";
const REMEDIATOR = "remediator";
const PROVIDER = "every role that calls the provider";
const API = "api";

const define = <const L extends Label, const T extends MetricDefinition["type"]>(
  definition: Omit<MetricDefinition<L>, "type"> & { type: T },
): MetricDefinition<L> & { type: T } => definition;

export const DEFINITIONS = {
  // --- The process itself ---------------------------------------------------------------------
  processStart: define({
    name: "process_start_time_seconds",
    type: "gauge",
    labels: [],
    by: EVERY,
    help: "When the process started, in seconds since the epoch.",
  }),
  processMemory: define({
    name: "process_resident_memory_bytes",
    type: "gauge",
    labels: [],
    by: EVERY,
    help: "Resident memory of the process, in bytes. Recipe processes are not counted.",
  }),
  processCpu: define({
    name: "process_cpu_seconds_total",
    type: "counter",
    labels: [],
    by: EVERY,
    help: "Processor time the process has used, user and system, in seconds.",
  }),
  buildInfo: define({
    name: `${PREFIX}build_info`,
    type: "gauge",
    labels: ["version", "role", "isolation"],
    by: EVERY,
    help: "Always 1. The version, the role of the process and, where it runs recipes, the isolation level.",
  }),
  databaseConnections: define({
    name: `${PREFIX}database_connections`,
    type: "gauge",
    labels: ["state"],
    by: EVERY,
    help: "Connections of this process's pool to the database: in_use, idle, and waiting — queries waiting for one.",
  }),
  spansExported: define({
    name: `${PREFIX}spans_exported_total`,
    type: "counter",
    labels: [],
    by: EVERY,
    help: "Spans the collector accepted.",
  }),
  spansDropped: define({
    name: `${PREFIX}spans_dropped_total`,
    type: "counter",
    labels: ["reason"],
    by: EVERY,
    help: "Spans that were not exported: queue_full, or export_failed — the collector did not answer or refused.",
  }),

  // --- Runs -----------------------------------------------------------------------------------
  schedulerLeader: define({
    name: `${PREFIX}scheduler_leader`,
    type: "gauge",
    labels: [],
    by: SCHEDULER,
    help: "1 while this scheduler holds the lease, 0 while it stands by.",
  }),
  runs: define({
    name: `${PREFIX}runs_total`,
    type: "counter",
    labels: ["kind", "status"],
    by: SCHEDULER,
    help: "Runs that ended, by kind and by how they ended: completed, failed, or skipped because another was still in progress.",
  }),
  runStageSeconds: define({
    name: `${PREFIX}run_stage_seconds`,
    type: "summary",
    labels: ["kind", "stage"],
    by: SCHEDULER,
    help: "Time the stages of runs took, in seconds, from the start a stage recorded to its end.",
  }),
  findings: define({
    name: `${PREFIX}findings_total`,
    type: "counter",
    labels: ["outcome"],
    by: SCHEDULER,
    help: "What runs did to findings: opened, closed, regressed.",
  }),
  inconsistencies: define({
    name: `${PREFIX}inconsistencies_total`,
    type: "counter",
    labels: [],
    by: SCHEDULER,
    help: "Results that were carried forward and did not match their re-evaluation in a full run.",
  }),
  runStageInProgress: define({
    name: `${PREFIX}run_stage_in_progress`,
    type: "gauge",
    labels: ["stage"],
    by: LEADER,
    help: "1 for the stage of the run in progress, 0 for every other stage. All 0 between runs.",
  }),
  lastRunFinished: define({
    name: `${PREFIX}last_run_finished_timestamp_seconds`,
    type: "gauge",
    labels: ["kind", "status"],
    by: LEADER,
    help: "When the last run of a kind ended with a status (completed, failed), in seconds since the epoch.",
  }),
  lastRunRepositories: define({
    name: `${PREFIX}last_run_repositories`,
    type: "gauge",
    labels: ["state"],
    by: LEADER,
    help: "Repositories of the last full or incremental run that completed: in_scope, planned, evaluated, failed, carried_forward.",
  }),

  // --- The queue ------------------------------------------------------------------------------
  jobs: define({
    name: `${PREFIX}jobs`,
    type: "gauge",
    labels: ["status"],
    by: LEADER,
    help: "Jobs of the run in progress: queued, active, done, dead (given up). All 0 between runs.",
  }),
  oldestQueued: define({
    name: `${PREFIX}jobs_oldest_queued_seconds`,
    type: "gauge",
    labels: [],
    by: LEADER,
    help: "How long the oldest job that could be taken has been waiting, in seconds.",
  }),
  workers: define({
    name: `${PREFIX}workers`,
    type: "gauge",
    labels: [],
    by: LEADER,
    help: "Workers that reported in the last two minutes.",
  }),
  workerSlots: define({
    name: `${PREFIX}worker_slots`,
    type: "gauge",
    labels: [],
    by: LEADER,
    help: "Jobs those workers can hold at once, together.",
  }),
  workerActive: define({
    name: `${PREFIX}worker_active_jobs`,
    type: "gauge",
    labels: [],
    by: LEADER,
    help: "Jobs and fixes those workers held when they last reported.",
  }),
  workerSlotsWanted: define({
    name: `${PREFIX}worker_slots_wanted`,
    type: "gauge",
    labels: [],
    by: LEADER,
    help: "Jobs and fixes a worker holds or could take now: what a number of workers is scaled on. Zero between runs.",
  }),

  // --- Jobs -----------------------------------------------------------------------------------
  jobsStarted: define({
    name: `${PREFIX}jobs_started_total`,
    type: "counter",
    labels: ["kind"],
    by: WORKER,
    help: "Jobs this worker took: first, or retry for a job that was started before.",
  }),
  jobsEnded: define({
    name: `${PREFIX}jobs_ended_total`,
    type: "counter",
    labels: ["outcome"],
    by: WORKER,
    help: "How the jobs this worker took ended: completed, given_up, put_back, or lost to another worker.",
  }),
  jobsPutBack: define({
    name: `${PREFIX}jobs_put_back_total`,
    type: "counter",
    labels: ["reason"],
    by: WORKER,
    help: "Jobs put back to be taken again, by reason: pace, budget, scheduler, content, sandbox, error, stopping.",
  }),
  jobSeconds: define({
    name: `${PREFIX}job_seconds`,
    type: "histogram",
    labels: [],
    buckets: SECONDS,
    by: WORKER,
    help: "Time from taking a job to letting go of it, in seconds.",
  }),
  jobStepSeconds: define({
    name: `${PREFIX}job_step_seconds`,
    type: "histogram",
    labels: ["step"],
    buckets: SECONDS,
    by: WORKER,
    help: "Time the steps of a job or of a fix took, in seconds: token, download, evaluate; for a fix, generate and verify.",
  }),
  downloadBytes: define({
    name: `${PREFIX}download_bytes_total`,
    type: "counter",
    labels: [],
    by: WORKER,
    help: "Bytes of repository content written to this worker's disk.",
  }),

  // --- Recipes --------------------------------------------------------------------------------
  recipeSeconds: define({
    name: `${PREFIX}recipe_evaluation_seconds`,
    type: "summary",
    labels: ["recipe", "status"],
    by: WORKER,
    help: "Evaluations of a recipe and the time they took, in seconds, by the status they found.",
  }),
  recipeErrors: define({
    name: `${PREFIX}recipe_errors_total`,
    type: "counter",
    labels: ["recipe", "kind"],
    by: WORKER,
    help: "Evaluations that ended in an error, by recipe and kind of error.",
  }),
  recipeProcessesEnded: define({
    name: `${PREFIX}recipe_processes_ended_total`,
    type: "counter",
    labels: ["reason"],
    by: WORKER,
    help: "Recipe processes this worker ended: time, or memory.",
  }),

  // --- The provider ---------------------------------------------------------------------------
  providerRequests: define({
    name: `${PREFIX}provider_requests_total`,
    type: "counter",
    labels: ["connection", "kind"],
    by: PROVIDER,
    help: "Requests sent to the provider, by connection and kind of request.",
  }),
  providerResponses: define({
    name: `${PREFIX}provider_responses_total`,
    type: "counter",
    labels: ["connection", "class"],
    by: PROVIDER,
    help: "Answers of the provider by class of status: 2xx, 3xx, 4xx, 5xx, or failed for a request that got none.",
  }),
  providerWaitSeconds: define({
    name: `${PREFIX}provider_wait_seconds_total`,
    type: "counter",
    labels: ["connection", "reason"],
    by: PROVIDER,
    help: "Seconds work was held back for the provider: pace — the installation's own per-minute budget — or budget, the provider's.",
  }),
  providerBudgetRemaining: define({
    name: `${PREFIX}provider_budget_remaining`,
    type: "gauge",
    labels: ["connection", "resource"],
    by: LEADER,
    help: "What is left of a connection's budget at the provider, as last reported, by resource.",
  }),
  providerBudgetLimit: define({
    name: `${PREFIX}provider_budget_limit`,
    type: "gauge",
    labels: ["connection", "resource"],
    by: LEADER,
    help: "The size of that budget.",
  }),
  providerBudgetReset: define({
    name: `${PREFIX}provider_budget_reset_timestamp_seconds`,
    type: "gauge",
    labels: ["connection", "resource"],
    by: LEADER,
    help: "When that budget is full again, in seconds since the epoch.",
  }),

  // --- Remediation ----------------------------------------------------------------------------
  fixes: define({
    name: `${PREFIX}fixes`,
    type: "gauge",
    labels: ["state"],
    by: LEADER,
    help: "Fixes by the state they are in.",
  }),
  remediationPaused: define({
    name: `${PREFIX}remediation_paused`,
    type: "gauge",
    labels: [],
    by: LEADER,
    help: "1 while writing is paused, by the control repo or by an operator.",
  }),
  remediationDryRun: define({
    name: `${PREFIX}remediation_dry_run`,
    type: "gauge",
    labels: [],
    by: LEADER,
    help: "1 while remediation.dryRun is on: fixes are generated and nothing is delivered.",
  }),
  connectionWritable: define({
    name: `${PREFIX}connection_writable`,
    type: "gauge",
    labels: ["connection"],
    by: LEADER,
    help: "For a connection declared read-write: 1 while it can be written to, 0 while it is read-only in effect.",
  }),
  recipeAutoSuspended: define({
    name: `${PREFIX}recipe_auto_suspended`,
    type: "gauge",
    labels: ["recipe"],
    by: LEADER,
    help: "1 for a recipe whose auto mode is suspended. Absent for every other recipe.",
  }),
  fixesGenerated: define({
    name: `${PREFIX}fixes_generated_total`,
    type: "counter",
    labels: ["outcome"],
    by: WORKER,
    help: "How generating a fix ended: verified, dry_run, rejected, not_needed, failed, put_back.",
  }),
  fixRejections: define({
    name: `${PREFIX}fix_rejections_total`,
    type: "counter",
    labels: ["reason"],
    by: WORKER,
    help: "Fixes rejected, by reason: stopped, threw, not_verified, no_change, not_a_file.",
  }),
  remediatorLeader: define({
    name: `${PREFIX}remediator_leader`,
    type: "gauge",
    labels: [],
    by: REMEDIATOR,
    help: "1 while this remediator holds the lease, 0 while it stands by.",
  }),
  deliveries: define({
    name: `${PREFIX}deliveries_total`,
    type: "counter",
    labels: ["outcome"],
    by: REMEDIATOR,
    help: "How attempts to deliver a fix ended: open, postponed, failed, not_needed, dry_run, abandoned.",
  }),
  pullRequests: define({
    name: `${PREFIX}pull_requests_total`,
    type: "counter",
    labels: ["outcome"],
    by: REMEDIATOR,
    help: "What became of pull requests: opened, updated, merged, declined, obsolete, abandoned, taken_over.",
  }),

  // --- The API --------------------------------------------------------------------------------
  httpRequests: define({
    name: `${PREFIX}http_requests_total`,
    type: "counter",
    labels: ["route", "method", "class"],
    by: EVERY,
    help: "Requests answered, by the pattern of the route — never the address — the method and the class of status.",
  }),
  httpSeconds: define({
    name: `${PREFIX}http_request_seconds`,
    type: "histogram",
    labels: [],
    buckets: SECONDS,
    by: EVERY,
    help: "Time it took to answer a request, in seconds.",
  }),
  signIns: define({
    name: `${PREFIX}signins_total`,
    type: "counter",
    labels: ["outcome"],
    by: API,
    help: "Sign-ins by outcome: signed_in, refused, failed, expired, cancelled.",
  }),
} as const satisfies Record<string, MetricDefinition<Label>>;

export type Metrics = { readonly [K in keyof typeof DEFINITIONS]: MetricOf<(typeof DEFINITIONS)[K]> };

/** The metrics, in a registry. In one that is not enabled they are there and keep nothing. */
export function createMetrics(registry: Registry): Metrics {
  const out: Record<string, unknown> = {};
  for (const [key, definition] of Object.entries(DEFINITIONS)) out[key] = registry.add(definition);
  return out as Metrics;
}

/** `2xx` for 204: what an answer is filed under. */
export const statusClass = (status: number): string => `${Math.floor(status / 100)}xx`;
