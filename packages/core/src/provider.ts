import { hashOf } from "./canonical.ts";
import { EngineError } from "./errors.ts";
import type { OrgDirectory } from "./host.ts";
import type { AttributeValue, NormalizedSettings, ProviderId, RepoInfo } from "./model/index.ts";

/** A repository as a provider reports it during inventory. */
export interface ProviderRepository {
  /** The provider's immutable identifier: it survives renames and transfers. */
  id: string;
  /**
   * What holds the repository at the provider: an organization or a user at GitHub, a project at
   * Azure DevOps. It has no `/` in it; it may have spaces and upper case.
   */
  owner: string;
  name: string;
  /**
   * `<owner>/<name>`: two parts, taken apart at the first `/`. It is how the repository is named
   * in a policy's reference, in the API and on the command line, as the provider writes it.
   */
  fullName: string;
  url: string;
  defaultBranch?: string;
  /** Head commit of the default branch. Absent for an empty repository. */
  headSha?: string;
  visibility: string;
  archived: boolean;
  disabled: boolean;
  empty: boolean;
  fork: boolean;
  topics: string[];
  languages: string[];
  /** Provider-defined properties (GitHub custom properties), under their own names. */
  properties: Record<string, AttributeValue>;
  createdAt?: string;
  pushedAt?: string;
  settings: NormalizedSettings;
}

/**
 * What is true of a provider whatever credentials it is given: known to a process that holds
 * none, such as a worker.
 */
export interface ProviderTraits {
  /**
   * Paths a fix may change only where the provider grants a permission of its own for them, as
   * prefixes: workflow files at GitHub. None where the provider has no such permission.
   */
  guardedPaths: readonly string[];
  /** The longest body a pull request is given, in characters. */
  pullRequestBodyLimit: number;
  /** Whether a commit made through the provider can make a file executable. */
  fileModes: boolean;
  /**
   * `listed`: a repository keeps a list of labels, and only those on it are put on a pull request.
   * `free`: a label exists by being put on, and every one asked for is.
   */
  labels: "listed" | "free";
}

export interface ProviderCapabilities extends ProviderTraits {
  /** Whether `mintToken` returns a token restricted to one repository. Where it does not, a worker is handed whatever the provider reads with. */
  scopedTokens: boolean;
  customProperties: boolean;
  /** Whether the provider can deliver a fix as a pull request at all. Whether it may is `writeAccess`. */
  pullRequests: boolean;
}

export interface MaterializeLimits {
  /** Total uncompressed size of the files written. */
  maxBytes: number;
  maxEntries: number;
}

export const DEFAULT_MATERIALIZE_LIMITS: MaterializeLimits = { maxBytes: 4 * 1024 * 1024 * 1024, maxEntries: 500_000 };

export interface MaterializeResult {
  files: number;
  bytes: number;
  /** Entries that were not written, and why (links, special files). */
  skipped: Array<{ path: string; reason: string }>;
  /** Files that are executable in the commit. They are written as ordinary files; a fix that changes one keeps it executable. */
  executables?: string[];
}

export interface RepositoryToken {
  token: string;
  /** ISO timestamp. Absent when the token does not expire by itself. */
  expiresAt?: string;
}

export interface RateLimit {
  resource: string;
  limit: number;
  remaining: number;
  /** ISO timestamp at which `remaining` returns to `limit`. */
  resetAt: string;
}

/** One request as it was sent: what kind, when, how long, and what answered. Never its address, its body or its token. */
export interface ObservedRequest {
  kind: string;
  method: string;
  resource: string;
  /** Milliseconds since the epoch. */
  startedAt: number;
  durationMs: number;
  /** Absent when no answer came. */
  status?: number;
  /** What is left of the budget the answer reported, if it reported one. */
  remaining?: number;
  error?: string;
}

export interface ProviderUsage {
  /** Requests sent since the provider object was created, by kind. */
  requests: Record<string, number>;
  /** The latest rate limit the provider reported, per resource. */
  rateLimits: RateLimit[];
}

export interface MaterializeOptions {
  /** Use this token instead of the provider's own credentials. */
  token?: string;
  limits?: Partial<MaterializeLimits>;
}

/**
 * Everything the engine needs from a source-control provider (SPEC §15).
 * The engine and the server are written against this interface and import no provider.
 */
export interface ScmProvider {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;
  /** Every repository of the connection, in pages, with settings. */
  listRepositories(): AsyncIterable<ProviderRepository[]>;
  /** One repository by `owner/name`, or null when it does not exist or cannot be seen. */
  getRepository(fullName: string): Promise<ProviderRepository | null>;
  getSettings(fullName: string): Promise<NormalizedSettings>;
  getDirectorySnapshot(): Promise<OrgDirectory>;
  /** The commit a branch, tag or commit-ish points at. */
  resolveCommit(fullName: string, ref: string): Promise<string>;
  /** Write the files of an exact commit under `directory`. */
  materialize(target: { fullName: string; sha: string }, directory: string, options?: MaterializeOptions): Promise<MaterializeResult>;
  /** A short-lived token that can read one repository. */
  mintToken(fullName: string): Promise<RepositoryToken>;
  usage(): ProviderUsage;
  /** Whether these credentials may deliver fixes in the connection's organization, and what is missing if not. One request. */
  writeAccess(): Promise<WriteAccess>;
  /**
   * Everything one delivery needs in one repository (SPEC §8.6), behind a credential that can write
   * there and nowhere else. The credential is obtained by this call and lives no longer than
   * the object.
   */
  openWriter(fullName: string, options?: { workflows?: boolean }): Promise<RepositoryWriter>;
  /** The state of many pull requests at once, by the identifiers `PullRequest.id` carries. One that is gone is absent from the answer. */
  pullRequests(ids: readonly string[]): Promise<Map<string, PullRequest>>;
}

/** Whether a provider lets the engine write, and what is missing when it does not. */
export interface WriteAccess {
  granted: boolean;
  /** What would have to be granted, in the provider's own words. */
  missing: string[];
  /** Whether workflow files may be changed as well. */
  workflows: boolean;
  /** Why not, when it is not a matter of permissions. */
  reason?: string;
}

/** One file of a commit: what it contains afterwards, or null when it is removed. */
export interface CommitChange {
  path: string;
  content: string | null;
  mode?: "100644" | "100755";
}

export interface BranchHead {
  sha: string;
  message: string;
  parents: string[];
}

export interface PullRequest {
  /** What `ScmProvider.pullRequests` takes. */
  id: string;
  number: number;
  url: string;
  status: "open" | "merged" | "closed";
  branch: string;
  /** The head of its branch, as the provider last saw it. */
  headSha: string;
  /** False when the branch it was opened from is gone. Undefined: not asked. */
  branchExists?: boolean;
  /** Null: the provider has not worked it out yet. Ask again; it is not a no. */
  mergeable?: boolean | null;
  /** For one that was closed without merging: whether these credentials closed it. Undefined: not known. */
  closedBySelf?: boolean;
  /** The labels it carries, where the provider says so with the pull request itself. */
  labels?: string[];
  mergedAt?: string;
  closedAt?: string;
  body?: string;
}

/**
 * The write side of a provider, for one repository. Every method is one request or a small,
 * fixed number of them, and each can be repeated: delivery looks before it acts.
 */
export interface RepositoryWriter {
  /** The head of a branch, or null when there is no such branch. */
  readBranch(branch: string): Promise<BranchHead | null>;
  /**
   * One commit of `changes` on top of the commit `base`, and `branch` pointing at it. The branch
   * is created; or, when `replace` names its current head, moved there from it whatever lies
   * between. Raises `BranchMovedError` when the branch is not where the caller says it is.
   */
  commit(input: {
    branch: string;
    base: string;
    message: string;
    changes: readonly CommitChange[];
    replace?: string;
  }): Promise<{ sha: string }>;
  /** The pull request of a branch: the open one, else the latest. Null when there never was one. */
  findPullRequest(branch: string): Promise<PullRequest | null>;
  /** Refused with a `ProviderError` of status 422 when the branch has an open pull request already. */
  openPullRequest(input: { branch: string; base: string; title: string; body: string }): Promise<PullRequest>;
  updatePullRequest(number: number, changes: { title?: string; body?: string }): Promise<void>;
  closePullRequest(number: number): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  /**
   * Put labels on a pull request, and return the ones put on. Where labels are a list the
   * repository keeps (`labels: "listed"`), only those on the list, and none is created; where a
   * label exists by being put on, all of them.
   */
  label(number: number, labels: readonly string[]): Promise<string[]>;
  /** Remove a branch. Nothing happens when it is gone already. */
  deleteBranch(branch: string): Promise<void>;
  /**
   * What a pull request changes, as the provider computes it against its base: for every path,
   * the Git name of its new content, or null when it is removed.
   */
  changedFiles(number: number): Promise<Map<string, string | null>>;
}

/** A branch was not where the caller expected it: somebody else moved, created or removed it. */
export class BranchMovedError extends EngineError {
  constructor(message: string) {
    super("BranchMovedError", message);
  }
}

/** What a TLS library says when it does not trust the certificate it was shown. */
const UNTRUSTED_CERTIFICATE = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
]);

/** The variable the runtime reads, when it starts, for certificate authorities besides the ones it carries. */
export const EXTRA_CERTIFICATES_VARIABLE = "NODE_EXTRA_CA_CERTS";

/**
 * When a request failed because the certificate of the other side is not trusted: what to say
 * of it. Not a failure of the network, and not one that another try changes — it is what a
 * network that inspects TLS, or a server with a certificate of an authority of its owner's,
 * looks like to a process that was not given that authority.
 */
export function untrustedCertificate(error: unknown, url: string): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : "";
  const named = typeof code === "string" && UNTRUSTED_CERTIFICATE.has(code);
  if (
    !named &&
    !/self[- ]signed certificate|unable to verify the first certificate|unable to get (local )?issuer certificate/i.test(message)
  ) {
    return undefined;
  }
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // Said as it was given.
  }
  return (
    `the certificate of ${host} is not trusted (${named ? code : message}). ` +
    `Where TLS is inspected on the way, or the server's certificate is of an authority of your own, ` +
    `give this process that authority's certificates: a PEM file, named in ${EXTRA_CERTIFICATES_VARIABLE}`
  );
}

export class NotImplementedError extends EngineError {
  constructor(what: string) {
    super("NotImplementedError", `${what} is not implemented yet`);
  }
}

export class ProviderError extends EngineError {
  constructor(
    message: string,
    readonly status?: number,
    /** True when the same request may succeed later. */
    readonly transient = false,
  ) {
    super("ProviderError", message);
  }
}

/** Raised when the provider says to stop until a given time. */
export class RateLimitedError extends EngineError {
  constructor(
    readonly resource: string,
    readonly resetAt: Date,
  ) {
    super("RateLimitedError", `Rate limit for ${resource} is exhausted until ${resetAt.toISOString()}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Attributes, scope, descriptors
// ---------------------------------------------------------------------------------------------

/** Where repository attributes come from (SPEC §5.4, §15). */
export interface AttributeSource {
  resolve(
    repository: ProviderRepository,
    connection: { id: string; organization?: string; project?: string | null },
  ): Record<string, AttributeValue>;
}

/**
 * The only attribute source in v1: the provider's own metadata. Custom properties appear under
 * their own names and never replace a built-in attribute.
 */
export const providerMetadataAttributes: AttributeSource = {
  resolve(repository, connection) {
    const attributes: Record<string, AttributeValue> = { ...repository.properties };
    attributes.connection = connection.id;
    attributes.org = connection.organization ?? repository.owner;
    // Where a connection covers one project of an organization, as at Azure DevOps.
    if (connection.project !== undefined && connection.project !== null) attributes.project = connection.project;
    attributes.archived = repository.archived;
    attributes.fork = repository.fork;
    // The moment of creation never changes; the moment of the last push is not an attribute a
    // result may silently depend on, so it is offered through settings (`lastPushAt`) instead.
    if (repository.createdAt !== undefined) attributes.created_at = repository.createdAt;
    return attributes;
  },
};

/** Someone a repository belongs to: a team or a person, as the organization names them. */
export interface Owner {
  kind: "team" | "user";
  /** How the owner is known at the source: a team slug, a login, an identifier of a service catalog. */
  id: string;
  name?: string;
}

/**
 * Who owns a repository (SPEC §15). Asked during inventory sync; the answer is stored with
 * the repository and returned by the API. A resolver may read a CODEOWNERS file, a custom
 * property or a service catalog; the engine does not care which.
 */
export interface OwnershipResolver {
  resolve(repository: ProviderRepository, connection: { id: string; organization?: string }): Owner[] | Promise<Owner[]>;
}

/** The resolver of v1: nobody is known to own anything. */
export const noOwners: OwnershipResolver = { resolve: () => [] };

export function repoInfoOf(provider: ProviderId, repository: ProviderRepository, attributes: Record<string, AttributeValue>): RepoInfo {
  const info: RepoInfo = {
    name: repository.name,
    fullName: repository.fullName,
    provider,
    visibility: repository.visibility,
    topics: [...repository.topics].sort(),
    languages: [...repository.languages],
    attributes,
  };
  if (repository.defaultBranch !== undefined) info.defaultBranch = repository.defaultBranch;
  if (repository.headSha !== undefined) info.headSha = repository.headSha;
  return info;
}

export interface ScopeExclusions {
  archived: boolean;
  disabled: boolean;
  empty: boolean;
  forks: boolean;
}

export const DEFAULT_SCOPE_EXCLUSIONS: ScopeExclusions = { archived: true, disabled: true, empty: true, forks: true };

/** Why a repository is not evaluated, or null when it is in scope (SPEC §5.5). */
export function exclusionReason(repository: ProviderRepository, exclusions: ScopeExclusions = DEFAULT_SCOPE_EXCLUSIONS): string | null {
  if (exclusions.archived && repository.archived) return "archived";
  if (exclusions.disabled && repository.disabled) return "disabled";
  if (exclusions.empty && (repository.empty || repository.headSha === undefined)) return "empty";
  if (exclusions.forks && repository.fork) return "fork";
  return null;
}

/** Stable hash of a settings snapshot: the `settings` input version. */
export function settingsHash(settings: NormalizedSettings): string {
  return hashOf(settings);
}

/** Stable hash of a directory snapshot: the `org` input version. Order and case do not matter. */
export function directoryHash(directory: OrgDirectory): string {
  const teams: Record<string, string[]> = {};
  for (const [slug, members] of Object.entries(directory.teams ?? {})) {
    teams[slug.toLowerCase()] = members.map((member) => member.toLowerCase()).sort();
  }
  return hashOf({ members: directory.members.map((member) => member.toLowerCase()).sort(), teams });
}

// ---------------------------------------------------------------------------------------------
// Access control seam
// ---------------------------------------------------------------------------------------------

/** Who is asking: a person who signed in, a token, or the system itself. */
export interface Subject {
  /** Stable identifier: the name of a token, the subject claim of a user. */
  id: string;
  kind: "token" | "user" | "system";
  /** The handle a user is known by at the identity provider. It can change; `id` does not. */
  login?: string;
  /** A user's name and e-mail, as the identity provider gave them. */
  name?: string;
  email?: string;
  /** A user's groups, from the claim configured to carry them. */
  groups?: readonly string[];
  /** What a token was created to do. Absent: whatever its policy allows — a token configured at deployment. */
  permissions?: readonly string[];
}

/**
 * What can be asked for. Every operation of the API names exactly one of these, and the list is
 * part of the OpenAPI document: a policy is written against these names, not against URLs.
 */
export const PERMISSIONS = {
  "status:read": "See what the installation is doing: its run, workers, queue and counts.",
  "inventory:read": "See connections, repositories, their settings, attributes and owners.",
  "catalog:read": "See recipes, catalog versions, policies and exemptions.",
  "results:read": "See results, their history, findings and evaluation records.",
  "scores:read": "See scores, trends, roll-ups, movers and annotations.",
  "runs:read": "See runs, their stages and health.",
  "scan:trigger": "Start a run, rescan a repository, run a recipe.",
  "audit:read": "See the audit log.",
  "tokens:manage": "Create and revoke API tokens.",
  "fixes:read": "See the fixes the engine proposed, their state and their diffs — which are content of the repositories.",
  "fix:propose": "Ask for a fix: have the engine open a pull request, or show the change it would make.",
  "remediation:control": "Pause and resume everything that writes to repositories, and resume a recipe whose fixes were suspended.",
  "campaigns:manage": "Begin, pause, resume and cancel campaigns: a recipe's fix rolled out across repositories.",
  "preview:run": "Try a recipe from a branch of the control repo across the repositories, without recording anything.",
} as const;
export type Permission = keyof typeof PERMISSIONS;

/** What a permission is asked about: a kind of thing, and — where the question is about one — which. */
export interface AccessResource {
  type: string;
  id?: string;
}

/**
 * Every API operation asks this before acting, and again for every item of a list it returns
 * (SPEC §10.4). `action` is a {@link Permission}. An answer about a resource without an `id` is
 * about the kind as a whole: "may this subject list repositories at all".
 */
export interface AccessPolicy {
  can(subject: Subject, action: string, resource: AccessResource): boolean | Promise<boolean>;
}

/** Whoever is authenticated may do everything the API offers. */
export const allowAuthenticated: AccessPolicy = { can: () => true };

/**
 * The default: a subject that carries permissions may do what they name, and one that carries
 * none — a person who signed in, a token configured at deployment — may do everything.
 */
export const byPermissions: AccessPolicy = {
  can: (subject, action) => subject.permissions === undefined || subject.permissions.includes(action),
};

// ---------------------------------------------------------------------------------------------
// Sign-in seam
// ---------------------------------------------------------------------------------------------

/** Who a person turned out to be, as the place they signed in at says. */
export interface Identity {
  /** Which provider vouches for it, e.g. `github`. */
  provider: string;
  /** The provider's durable id of the account: it survives a rename. */
  id: string;
  /** The handle people know the account by. It can change. */
  login: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
}

/** What goes out with the person and must come back with them. */
export interface SignInRequest {
  /** Where the provider sends the person back to. */
  redirectUri: string;
  /** An unguessable value the provider returns untouched. */
  state: string;
  /** PKCE: the SHA-256 of `verifier`, base64url. */
  challenge: string;
}

/**
 * A place people can sign in at with an authorization-code flow: GitHub now, any OpenID Connect
 * provider later. The server knows nothing about the provider beyond this.
 */
export interface SignInProvider {
  readonly id: string;
  /** What the sign-in button says. */
  readonly label: string;
  /** Where to send the browser. */
  authorizeUrl(request: SignInRequest): string;
  /** Turn what came back into an identity. Whatever credential the provider issued on the way is not kept. */
  identify(answer: { code: string; verifier: string; redirectUri: string }): Promise<Identity>;
}

/** Signing in did not work, for a reason that can be shown to the person. */
export class SignInError extends Error {
  override readonly name = "SignInError";
}
