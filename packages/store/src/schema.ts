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
  api_url: string | null;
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
}

export interface RepositoryTable {
  id: Generated<number>;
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
  engine_version: string;
  created_at: GeneratedTimestamp;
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
  kind: "code" | "yaml" | "standard";
  origin: "standard" | "local";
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
}

export type RunKind = "incremental" | "full" | "rescan" | "recipe";
export type RunStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface RunTable {
  id: Generated<number>;
  kind: RunKind;
  status: RunStatus;
  trigger: "schedule" | "api" | "startup";
  requested_by: string | null;
  params: GeneratedJson<{ repositoryId?: number; recipeId?: string }>;
  catalog_version_id: number | null;
  /** The stage in progress, or the one that failed. */
  stage: string | null;
  stages: GeneratedJson<Record<string, { startedAt: string; finishedAt?: string; detail?: Record<string, unknown> }>>;
  health: GeneratedJson<Record<string, unknown>>;
  /** The moment the run's fingerprints are computed against. Fixed when the run starts. */
  clock: Timestamp | null;
  error: string | null;
  scheduled_for: Timestamp | null;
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
  /** What counts, after exemptions and grace periods. Equal to `raw_status` until M2. */
  effective_status: string;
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
};
