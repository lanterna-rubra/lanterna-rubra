/**
 * The recipe model: every type a recipe author touches.
 *
 * This module is deliberately free of engine code and of side effects. It is what ends up inside a
 * recipe bundle, so it must stay small, and nothing in it may rely on object identity across
 * copies of the SDK (no `instanceof`, no module-level state).
 */

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const INPUT_KINDS = ["content", "settings", "org", "external", "clock"] as const;
export type InputKind = (typeof INPUT_KINDS)[number];

export const PROVIDER_IDS = ["github", "azure-devops"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const STATUSES = ["pass", "fail", "not_applicable", "blocked", "exempt", "error"] as const;
export type Status = (typeof STATUSES)[number];

// ---------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------

/** A location in the repository that supports a failure. */
export interface Evidence {
  path?: string;
  line?: number;
  detail: string;
}

export interface PassResult<D = unknown> {
  status: "pass";
  message?: string;
  /** Handed to recipes that declare this one in `dependsOn`. */
  data?: D;
}

export interface FailResult<D = unknown> {
  status: "fail";
  /** Human-readable, actionable by a repository owner without reading the recipe's source. */
  message: string;
  evidence: Evidence[];
  data?: D;
}

export type CheckResult<D = unknown> = PassResult<D> | FailResult<D>;

// ---------------------------------------------------------------------------------------------
// Context API
// ---------------------------------------------------------------------------------------------

export type AttributeValue = string | number | boolean | string[];

export interface RepoInfo {
  name: string;
  fullName: string;
  provider: ProviderId | "local";
  defaultBranch?: string;
  headSha?: string;
  visibility?: string;
  topics: string[];
  languages: string[];
  attributes: Record<string, AttributeValue>;
}

export interface FileEntry {
  path: string;
  size: number;
}

/** Read-only view of the repository's default branch. All paths are relative, POSIX-style. */
export interface FilesApi {
  /** True for a file or a directory. Accepts a glob pattern. */
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  readJson<T = unknown>(path: string): Promise<T>;
  readYaml<T = unknown>(path: string): Promise<T>;
  /** Paths of files matching any of the patterns, sorted. */
  glob(patterns: string | string[]): Promise<string[]>;
  /** Files under `dir` (the whole repository when omitted), sorted by path. */
  list(dir?: string): Promise<FileEntry[]>;
}

/**
 * Protection of a branch, whatever mechanism the provider uses for it (on GitHub: classic branch
 * protection and rulesets, combined so that each field states what is actually enforced).
 */
export interface BranchSettings {
  name?: string;
  /** True when the branch cannot be freely pushed to: pull requests are required, or force pushes and deletion are blocked. */
  protected?: boolean;
  requiresPullRequest?: boolean;
  /** Approvals required on a pull request; 0 when pull requests are not required. */
  requiredApprovals?: number;
  requiresCodeOwnerReview?: boolean;
  requiresStatusChecks?: boolean;
  /** Names of the required checks, sorted. */
  requiredStatusChecks?: string[];
  allowsForcePush?: boolean;
  allowsDeletion?: boolean;
  requiresLinearHistory?: boolean;
  requiresSignedCommits?: boolean;
}

export interface MergeSettings {
  allowMergeCommit?: boolean;
  allowSquash?: boolean;
  allowRebase?: boolean;
  allowAutoMerge?: boolean;
  deleteBranchOnMerge?: boolean;
}

/** Provider-neutral repository settings. Extended as providers are added. */
export interface NormalizedSettings {
  defaultBranch?: BranchSettings;
  visibility?: string;
  /** Absent when the repository has no description. */
  description?: string;
  homepage?: string;
  merge?: MergeSettings;
  /** Enabled repository features, by name (for example `issues`, `wiki`). */
  features?: Record<string, boolean>;
  /** ISO timestamp of the last push to any branch. */
  lastPushAt?: string;
  /** Selected parts of the provider's own payload, for what the neutral model does not cover. */
  raw?: unknown;
}

export interface SettingsApi {
  get(): Promise<NormalizedSettings>;
}

export interface Team {
  slug: string;
  members: string[];
}

export interface OrgApi {
  /** True when the handle names a current member or a team. A leading `@` is ignored. */
  exists(handle: string): Promise<boolean>;
  team(slug: string): Promise<Team | null>;
  members(team: string): Promise<string[]>;
}

export interface DependencyResult<D = unknown> {
  status: Status;
  data: D;
}

export interface HttpRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export interface HttpApi {
  /** Restricted to the hosts the recipe declares in `network`. */
  fetch(url: string, init?: HttpRequestInit): Promise<HttpResponse>;
}

export interface SecretsApi {
  /**
   * The value of a secret the recipe declares in `secrets`. Asking for any other is an error.
   * A recipe is evaluated only where every secret it declares is set, so a declared one is there.
   */
  get(name: string): Promise<string>;
}

export interface LogApi {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface ClockApi {
  /** The evaluation time. Use this instead of `Date.now()` so that results are reproducible. */
  now(): Date;
}

export interface CheckContext<P = Record<string, never>> {
  readonly repo: RepoInfo;
  readonly files: FilesApi;
  readonly settings: SettingsApi;
  readonly org: OrgApi;
  readonly params: P;
  readonly http: HttpApi;
  readonly secrets: SecretsApi;
  readonly log: LogApi;
  readonly clock: ClockApi;
  /** Result of a recipe listed in `dependsOn`. */
  // The data shape is the dependency's own contract.
  dep<D = any>(id: string): DependencyResult<D>;
}

export interface ChangesApi {
  write(path: string, content: string): void;
  delete(path: string): void;
  move(from: string, to: string): void;
}

export interface TemplatesApi {
  render(name: string, vars?: Record<string, unknown>): Promise<string>;
}

export interface FixContext<P = Record<string, never>> extends CheckContext<P> {
  readonly changes: ChangesApi;
  readonly templates: TemplatesApi;
}

/** What a fix returns: the text of the pull request that will carry its change set. */
export interface FixDescription {
  title: string;
  body: string;
}

// ---------------------------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------------------------

export interface ParamsIssue {
  readonly path: ReadonlyArray<PropertyKey>;
  readonly message: string;
}

/**
 * Structural type of a parameter schema. A Zod schema satisfies it; so does anything else with a
 * compatible `safeParse`. The engine never imports the schema library itself.
 */
export interface ParamsSchema<T = unknown> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: ReadonlyArray<ParamsIssue> } };
}

export type InferParams<S> = S extends ParamsSchema<infer T> ? T : Record<string, never>;

// ---------------------------------------------------------------------------------------------
// Recipe definition
// ---------------------------------------------------------------------------------------------

export type AttributeMatch = string | number | boolean | Array<string | number | boolean>;

export interface AppliesToSpec {
  /** Every listed attribute must match. A list means "any of". */
  attributes?: Record<string, AttributeMatch>;
  /** A path or glob (or several, any of which may match). */
  fileExists?: string | string[];
}

export type AppliesTo<P> = AppliesToSpec | ((ctx: CheckContext<P>) => boolean | Promise<boolean>);

export interface RecipeManifest {
  /** Stable, unique, kebab-case. Never reused. */
  id: string;
  /** Semver. */
  version: string;
  title: string;
  description: string;
  severity: Severity;
  category?: string;
  tags?: string[];
  docsUrl?: string;
  /** Recipes that must pass before this one is evaluated. */
  dependsOn?: string[];
  /** What the result depends on. Defaults to `['content']`. */
  inputs?: InputKind[];
  /** Restrict to these providers. Defaults to all. */
  providers?: ProviderId[];
  /** Hosts the recipe may call through `ctx.http`. Defaults to none. */
  network?: string[];
  /**
   * Secrets the recipe may ask for through `ctx.secrets`, by name: `SONAR_TOKEN`. Whoever runs
   * the recipe sets each in the environment as `LR_SECRET_<NAME>`. Defaults to none.
   */
  secrets?: string[];
  /**
   * How long a result stays valid when it depends on something outside the repository: a number
   * and a unit, such as `"12h"` or `"7d"`. Required when `inputs` contains `external`.
   */
  ttl?: string;
}

export interface RecipeDefinition<S extends ParamsSchema | undefined = undefined> extends RecipeManifest {
  params?: S;
  appliesTo?: AppliesTo<InferParams<S>>;
  check(ctx: CheckContext<InferParams<S>>): CheckResult | Promise<CheckResult>;
  fix?(ctx: FixContext<InferParams<S>>, result: FailResult): FixDescription | Promise<FixDescription>;
}

export const RECIPE_BRAND = "__lanternaRubraRecipe";

/** A validated, normalized recipe. Produced by `defineRecipe`. */
export interface Recipe extends Required<Pick<RecipeManifest, "dependsOn" | "inputs" | "network" | "secrets" | "tags">> {
  readonly [RECIPE_BRAND]: 1;
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;
  readonly severity: Severity;
  readonly category?: string;
  readonly docsUrl?: string;
  readonly providers?: ProviderId[];
  readonly ttl?: string;
  readonly params?: ParamsSchema;
  // Parameters are validated at run time.
  readonly appliesTo?: AppliesTo<any>;
  // Parameters are validated at run time.
  check(ctx: CheckContext<any>): CheckResult | Promise<CheckResult>;
  // Parameters are validated at run time.
  fix?(ctx: FixContext<any>, result: FailResult): FixDescription | Promise<FixDescription>;
}
