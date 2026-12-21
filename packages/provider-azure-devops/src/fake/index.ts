/**
 * A stand-in for the parts of Azure DevOps Services that Lanterna Rubra uses: one organization
 * and one project of it, served over HTTP as the service serves them. It keeps repositories
 * with commits, refs and pull requests in memory, and records what was written.
 */
import { constants, createHash, verify, X509Certificate } from "node:crypto";

import { gitBlobSha } from "@lanterna-rubra/core";

import { POLICY_TYPES, type PolicyConfiguration } from "../inventory.ts";
import { zip, type ZipEntry } from "./zip.ts";

export { type ZipEntry, zip } from "./zip.ts";
export { type SelfSignedCertificate, selfSignedCertificate } from "./certificate.ts";

export type FakeFiles = Record<string, string | Uint8Array>;
type Mode = "100644" | "100755" | "120000" | "160000";
interface Blob {
  content: Uint8Array;
  mode: Mode;
}
type Tree = Map<string, Blob>;

export interface FakeCommit {
  sha: string;
  treeId: string;
  parents: string[];
  message: string;
  /** The identity that made it. */
  by: string;
}

export interface FakeRepositorySpec {
  name: string;
  /** Files of the default branch. */
  files?: FakeFiles;
  /** Files that are executable. */
  executable?: string[];
  /** Links, by path, to their targets. */
  links?: Record<string, string>;
  /** Paths that are submodules. */
  submodules?: string[];
  /** Entries added to the archive as they are: hostile paths, sizes that lie. */
  extraEntries?: ZipEntry[];
  defaultBranch?: string;
  disabled?: boolean;
  empty?: boolean;
  fork?: boolean;
}

export interface FakeThread {
  id: number;
  content?: string;
  status?: number;
  properties?: Record<string, { $type: string; $value: string }>;
  identities?: Record<string, { id: string; displayName: string }>;
  by: string;
}

export interface FakePull {
  number: number;
  repository: string;
  title: string;
  description: string;
  /** The branch it was opened from. */
  branch: string;
  base: string;
  status: "active" | "abandoned" | "completed";
  createdBy: string;
  closedBy?: string;
  closedDate?: string;
  creationDate: string;
  headSha: string;
  labels: string[];
  threads: FakeThread[];
  iterations: number;
  /** How many more times "does it merge?" is answered "not worked out yet". */
  pending: number;
}

/** A request that could change something. */
export interface FakeWrite {
  kind: string;
  repository?: string;
  /** The name of whoever the token belongs to. */
  by: string;
  /** The token it carried. */
  token: string;
  at: number;
  detail?: Record<string, unknown>;
}

export interface FakeToken {
  /** Whose it is. */
  name: string;
  /** Whether its scope includes writing code. */
  write?: boolean;
  /** What its owner is permitted on the project's repositories, as bits. All a delivery needs, unless said otherwise. */
  permissions?: number;
}

/** A service principal: how it proves who it is, and what its tokens may do. */
export interface FakePrincipal extends FakeToken {
  tenantId: string;
  /** Its client secret. */
  secret?: string;
  /** Its certificate, as PEM: what the directory holds, the public half. */
  certificate?: string;
}

/** Azure DevOps, as the directory knows it. */
const RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
/** Where the stand-in plays the directory, under its own address. */
const LOGIN = "_login";

export interface FakeAzureDevOpsOptions {
  organization?: string;
  project?: string;
  visibility?: "private" | "public";
  /** Tokens the service knows, by their value. */
  tokens?: Record<string, FakeToken>;
  /** Service principals of the directory the organization is connected to, by client id. */
  principals?: Record<string, FakePrincipal>;
  /** How long a principal's token lasts, in seconds. The real one: about an hour. */
  tokenSeconds?: number;
  /** Requests per window before the fake refuses, and the window. The real one counts in its own units over five minutes. */
  rateLimit?: { limit: number; windowMs: number };
  /** How often the first question about a new pull request is answered "not worked out yet". */
  mergeChecks?: number;
}

interface Repository {
  id: string;
  name: string;
  spec: FakeRepositorySpec;
  refs: Map<string, string>;
  /** Who created each ref: its creator may move it anywhere. */
  creators: Map<string, string>;
  commits: Map<string, FakeCommit & { tree: Tree }>;
  defaultBranch?: string;
}

interface Failure {
  match: RegExp;
  status: number;
  left: number;
  headers?: Record<string, string>;
}

const ZERO = "0".repeat(40);
const HEADS = "refs/heads/";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ALL_PERMISSIONS = 2 | 4 | 8 | 16 | 16384;

const sha1 = (input: string): string => new Bun.CryptoHasher("sha1").update(input).digest("hex");
const guid = (input: string): string => {
  const hex = new Bun.CryptoHasher("sha256").update(input).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};
const bytes = (content: string | Uint8Array): Uint8Array => (typeof content === "string" ? encoder.encode(content) : content);

function treeIdOf(tree: Tree): string {
  return sha1(
    [...tree]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, blob]) => `${blob.mode} ${path}\0${gitBlobSha(blob.content)}`)
      .join("\n"),
  );
}

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly typeKey = "Error",
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export class FakeAzureDevOps {
  readonly organization: string;
  readonly project: string;
  readonly projectId: string;
  /** Every request that could change something, in order. */
  readonly writes: FakeWrite[] = [];
  /** Every request, by method and path. */
  readonly requests: string[] = [];
  /** The policy configurations of the project. */
  policies: PolicyConfiguration[] = [];
  /** The people of the project: the members of its default team. */
  members: string[] = [];
  /** The project's other teams, by name. */
  teams: Record<string, string[]> = {};
  readonly tokens = new Map<string, FakeToken>();
  /** The tokens of principals that were given out: when each runs out. */
  readonly issued: Array<{ clientId: string; token: string; expiresAt: number }> = [];
  mergeChecks: number;
  private readonly repositories = new Map<string, Repository>();
  private readonly pullRequests: FakePull[] = [];
  private readonly failures: Failure[] = [];
  private server: ReturnType<typeof Bun.serve> | undefined;
  private counter = 1;
  private window = { started: 0, used: 0 };

  constructor(private readonly options: FakeAzureDevOpsOptions = {}) {
    this.organization = options.organization ?? "acme";
    this.project = options.project ?? "acme";
    this.projectId = guid(`project:${this.project}`);
    this.mergeChecks = options.mergeChecks ?? 0;
    for (const [token, owner] of Object.entries(options.tokens ?? {})) this.tokens.set(token, owner);
  }

  // --- Running ---------------------------------------------------------------------------------

  start(): this {
    this.server = Bun.serve({ port: 0, fetch: (request) => this.respond(request) });
    return this;
  }

  async stop(): Promise<void> {
    await this.server?.stop(true);
    this.server = undefined;
  }

  /** Where the directory is: what a service principal is given in place of `https://login.microsoftonline.com`. */
  get loginUrl(): string {
    return `${this.url}/${LOGIN}`;
  }

  /** The tokens of a principal stop being accepted now, as if their hour had passed. */
  expireTokens(): void {
    for (const item of this.issued) item.expiresAt = 0;
  }

  /** Where the service is: what a provider is given in place of `https://dev.azure.com`. */
  get url(): string {
    if (!this.server) throw new Error("The fake is not running");
    return `http://localhost:${this.server.port}`;
  }

  /** The next requests whose method and path match are answered with this status. */
  failNext(match: RegExp, status: number, times = 1, headers?: Record<string, string>): void {
    this.failures.push({ match, status, left: times, ...(headers ? { headers } : {}) });
  }

  // --- The estate ------------------------------------------------------------------------------

  /** The identifier the service knows a person or a token's owner by. */
  identity(name: string): string {
    return guid(`identity:${name}`);
  }

  private find(nameOrId: string): Repository | undefined {
    const wanted = nameOrId.toLowerCase();
    for (const repository of this.repositories.values()) {
      if (repository.id === wanted || repository.name.toLowerCase() === wanted) return repository;
    }
    return undefined;
  }

  private of(name: string): Repository {
    const repository = this.find(name);
    if (!repository) throw new Error(`The fake has no repository "${name}"`);
    return repository;
  }

  addRepository(spec: FakeRepositorySpec): string {
    const id = guid(`repository:${this.counter++}:${spec.name}`);
    const repository: Repository = { id, name: spec.name, spec, refs: new Map(), creators: new Map(), commits: new Map() };
    this.repositories.set(id, repository);
    if (spec.empty) return id;
    const tree: Tree = new Map();
    for (const [path, content] of Object.entries(spec.files ?? {})) {
      tree.set(path, { content: bytes(content), mode: spec.executable?.includes(path) ? "100755" : "100644" });
    }
    for (const [path, target] of Object.entries(spec.links ?? {})) tree.set(path, { content: bytes(target), mode: "120000" });
    for (const path of spec.submodules ?? []) tree.set(path, { content: bytes(sha1(`submodule:${path}`)), mode: "160000" });
    repository.defaultBranch = spec.defaultBranch ?? "main";
    const commit = this.makeCommit(repository, tree, [], "Initial commit", "alice");
    repository.refs.set(`${HEADS}${repository.defaultBranch}`, commit.sha);
    return id;
  }

  rename(from: string, to: string): void {
    this.of(from).name = to;
  }

  remove(name: string): void {
    this.repositories.delete(this.of(name).id);
  }

  /** Protect a repository's default branch with a number of required reviewers, as the pages do. */
  protect(name: string, approvals = 1): void {
    const repository = this.of(name);
    this.policies.push({
      id: this.counter++,
      isEnabled: true,
      isBlocking: true,
      isDeleted: false,
      type: { id: POLICY_TYPES.minimumReviewers, displayName: "Minimum number of reviewers" },
      settings: {
        minimumApproverCount: approvals,
        creatorVoteCounts: false,
        scope: [{ repositoryId: repository.id, refName: `${HEADS}${repository.defaultBranch ?? "main"}`, matchKind: "Exact" }],
      },
    });
  }

  private makeCommit(repository: Repository, tree: Tree, parents: string[], message: string, by: string): FakeCommit & { tree: Tree } {
    const treeId = treeIdOf(tree);
    const commit = {
      sha: sha1(`commit:${repository.id}:${this.counter++}:${treeId}:${parents.join()}:${message}`),
      treeId,
      parents,
      message,
      by,
      tree,
    };
    repository.commits.set(commit.sha, commit);
    return commit;
  }

  private apply(tree: Tree, changes: Record<string, string | Uint8Array | null>): Tree {
    const next: Tree = new Map(tree);
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) next.delete(path);
      else next.set(path, { content: bytes(content), mode: next.get(path)?.mode ?? "100644" });
    }
    return next;
  }

  /** A person's commit on a branch — the default one unless another is named. Returns its SHA. */
  pushTo(name: string, branch: string | undefined, changes: Record<string, string | null>, by = "alice"): string {
    const repository = this.of(name);
    const ref = `${HEADS}${branch ?? repository.defaultBranch ?? "main"}`;
    const head = repository.refs.get(ref);
    const tree = head === undefined ? new Map() : (repository.commits.get(head) as { tree: Tree }).tree;
    const commit = this.makeCommit(repository, this.apply(tree, changes), head === undefined ? [] : [head], "A change", by);
    this.moveRef(repository, ref, commit.sha);
    if (repository.defaultBranch === undefined) repository.defaultBranch = branch ?? "main";
    return commit.sha;
  }

  push(name: string, changes: Record<string, string | null>): string {
    return this.pushTo(name, undefined, changes);
  }

  private moveRef(repository: Repository, ref: string, sha: string): void {
    repository.refs.set(ref, sha);
    for (const pull of this.pullRequests) {
      if (pull.repository === repository.id && pull.status === "active" && `${HEADS}${pull.branch}` === ref) {
        pull.headSha = sha;
        pull.iterations++;
        pull.pending = this.mergeChecks;
      }
    }
  }

  // --- For tests to read -----------------------------------------------------------------------

  branches(name: string): Record<string, string> {
    return Object.fromEntries(
      [...this.of(name).refs].filter(([ref]) => ref.startsWith(HEADS)).map(([ref, sha]) => [ref.slice(HEADS.length), sha]),
    );
  }

  commitOf(name: string, sha: string): FakeCommit | undefined {
    const commit = this.of(name).commits.get(sha);
    return commit ? { sha: commit.sha, treeId: commit.treeId, parents: commit.parents, message: commit.message, by: commit.by } : undefined;
  }

  /** The files of a commit, as text. */
  filesAt(name: string, sha: string): Record<string, string> {
    const commit = this.of(name).commits.get(sha);
    return Object.fromEntries([...(commit?.tree ?? [])].map(([path, blob]) => [path, decoder.decode(blob.content)]));
  }

  executablesAt(name: string, sha: string): string[] {
    return [...(this.of(name).commits.get(sha)?.tree ?? [])].filter(([, blob]) => blob.mode === "100755").map(([path]) => path);
  }

  pulls(name: string): FakePull[] {
    const id = this.of(name).id;
    return this.pullRequests.filter((pull) => pull.repository === id);
  }

  pull(number: number): FakePull {
    const pull = this.pullRequests.find((item) => item.number === number);
    if (!pull) throw new Error(`The fake has no pull request ${number}`);
    return pull;
  }

  /** What a pull request changes: path → content, or null for a removed file. */
  diffOf(number: number): Record<string, string | null> {
    const pull = this.pull(number);
    const repository = this.repositories.get(pull.repository) as Repository;
    return Object.fromEntries(
      [...this.changes(repository, pull.headSha, pull.base)].map(([path, blob]) => [
        path,
        blob === null ? null : decoder.decode(blob.content),
      ]),
    );
  }

  /** Requests that could change something, by kind. */
  writeCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const write of this.writes) counts[write.kind] = (counts[write.kind] ?? 0) + 1;
    return counts;
  }

  // --- What people do --------------------------------------------------------------------------

  /** Complete a pull request, as a person who presses the button: one commit on the base. Returns the new head of the base. */
  merge(name: string, number: number, by = "alice"): string {
    const pull = this.pull(number);
    const repository = this.of(name);
    const ref = `${HEADS}${pull.base}`;
    const base = repository.refs.get(ref) as string;
    const changes = Object.fromEntries(
      [...this.changes(repository, pull.headSha, pull.base)].map(([path, blob]) => [path, blob?.content ?? null]),
    );
    const tree = this.apply((repository.commits.get(base) as { tree: Tree }).tree, changes);
    const commit = this.makeCommit(repository, tree, [base], `Merged PR ${number}: ${pull.title}`, by);
    this.moveRef(repository, ref, commit.sha);
    pull.status = "completed";
    pull.closedBy = this.identity(by);
    pull.closedDate = new Date().toISOString();
    return commit.sha;
  }

  /** Abandon a pull request, as a person does. */
  close(name: string, number: number, by = "alice"): void {
    this.of(name);
    this.abandon(this.pull(number), by);
  }

  /** Delete a branch, as a person does. A pull request from it stays as it is: the service closes nothing for it. */
  removeBranch(name: string, branch: string, _by = "alice"): void {
    this.of(name).refs.delete(`${HEADS}${branch}`);
  }

  private abandon(pull: FakePull, by: string): void {
    pull.status = "abandoned";
    pull.closedDate = new Date().toISOString();
    // Who did it is not on the pull request: it is in the thread the service writes for the change.
    pull.threads.push({
      id: this.counter++,
      by,
      properties: {
        CodeReviewThreadType: { $type: "System.String", $value: "StatusUpdate" },
        CodeReviewStatus: { $type: "System.String", $value: "Abandoned" },
        CodeReviewStatusUpdatedByIdentity: { $type: "System.String", $value: "1" },
      },
      identities: { "1": { id: this.identity(by), displayName: by } },
    });
  }

  // --- Git, as much of it as is needed ---------------------------------------------------------

  private ancestors(repository: Repository, sha: string): Set<string> {
    const seen = new Set<string>();
    const queue = [sha];
    while (queue.length > 0) {
      const next = queue.pop() as string;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(repository.commits.get(next)?.parents ?? []));
    }
    return seen;
  }

  /** The newest commit of the base branch that the head is built on. */
  private mergeBase(repository: Repository, headSha: string, base: string): string | undefined {
    const mine = this.ancestors(repository, headSha);
    for (let sha = repository.refs.get(`${HEADS}${base}`); sha !== undefined; sha = repository.commits.get(sha)?.parents[0]) {
      if (mine.has(sha)) return sha;
    }
    return undefined;
  }

  /** What a branch changes against where it left its base: path → new blob, or null. */
  private changes(repository: Repository, headSha: string, base: string): Map<string, Blob | null> {
    const from = this.mergeBase(repository, headSha, base);
    const before: Tree = from === undefined ? new Map() : (repository.commits.get(from) as { tree: Tree }).tree;
    const after: Tree = repository.commits.get(headSha)?.tree ?? new Map();
    const out = new Map<string, Blob | null>();
    for (const [path, blob] of after) {
      const was = before.get(path);
      if (!was || gitBlobSha(was.content) !== gitBlobSha(blob.content) || was.mode !== blob.mode) out.set(path, blob);
    }
    for (const path of before.keys()) if (!after.has(path)) out.set(path, null);
    return out;
  }

  private mergeable(repository: Repository, pull: FakePull): boolean {
    const from = this.mergeBase(repository, pull.headSha, pull.base);
    const tip = repository.refs.get(`${HEADS}${pull.base}`);
    if (from === undefined || tip === undefined) return false;
    if (from === tip) return true;
    const before = (repository.commits.get(from) as { tree: Tree }).tree;
    const now = (repository.commits.get(tip) as { tree: Tree }).tree;
    // A conflict: the base changed a file the pull request changes too.
    for (const path of this.changes(repository, pull.headSha, pull.base).keys()) {
      const a = before.get(path);
      const b = now.get(path);
      if ((a === undefined) !== (b === undefined) || (a && b && gitBlobSha(a.content) !== gitBlobSha(b.content))) return false;
    }
    return true;
  }

  // --- HTTP ------------------------------------------------------------------------------------

  private json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
  }

  private limitHeaders(): Record<string, string> {
    const limit = this.options.rateLimit;
    if (!limit) return {};
    return {
      "x-ratelimit-resource": "fake",
      "x-ratelimit-limit": String(limit.limit),
      "x-ratelimit-remaining": String(Math.max(0, limit.limit - this.window.used)),
      "x-ratelimit-reset": String(Math.ceil((this.window.started + limit.windowMs) / 1000)),
    };
  }

  private caller(request: Request): { token: string; owner: FakeToken } {
    const header = request.headers.get("authorization") ?? "";
    let token: string | undefined;
    if (header.startsWith("Basic ")) token = Buffer.from(header.slice(6), "base64").toString("utf8").split(":").slice(1).join(":");
    else if (header.startsWith("Bearer ")) token = header.slice(7);
    const owner = token === undefined ? undefined : this.tokens.get(token);
    if (token === undefined || !owner) throw new Refused(401, "The token was not accepted.", "UnauthorizedRequestException");
    const issued = this.issued.find((item) => item.token === token);
    if (issued && issued.expiresAt <= Date.now()) throw new Refused(401, "The token has run out.", "UnauthorizedRequestException");
    return { token, owner };
  }

  private async respond(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const line = `${request.method} ${url.pathname}${url.search}`;
    this.requests.push(line);
    const limit = this.options.rateLimit;
    if (limit) {
      if (Date.now() - this.window.started >= limit.windowMs) this.window = { started: Date.now(), used: 0 };
      this.window.used++;
      if (this.window.used > limit.limit) {
        const wait = Math.max(1, Math.ceil((this.window.started + limit.windowMs - Date.now()) / 1000));
        return this.json({ message: "TF400733: The request has been canceled: too many requests." }, 429, {
          ...this.limitHeaders(),
          "retry-after": String(wait),
        });
      }
    }
    const failure = this.failures.find((item) => item.left > 0 && item.match.test(line));
    if (failure) {
      failure.left--;
      return this.json({ message: `The fake was told to answer ${failure.status}.` }, failure.status, failure.headers);
    }
    try {
      const response = await this.route(request, url);
      for (const [name, value] of Object.entries(this.limitHeaders())) response.headers.set(name, value);
      return response;
    } catch (error) {
      if (error instanceof Refused) {
        return this.json({ $id: "1", message: error.message, typeKey: error.typeKey, errorCode: 0 }, error.status, error.headers);
      }
      return this.json({ message: `The fake failed: ${(error as Error).message}` }, 500);
    }
  }

  /** The directory's token endpoint, for a principal that signs in with a secret or a certificate. */
  private async login(request: Request, url: URL, tenant: string): Promise<Response> {
    const refuse = (status: number, error: string, description: string) =>
      this.json({ error, error_description: `${description}\r\nTrace ID: 00000000-0000-0000-0000-000000000000` }, status);
    if (request.method !== "POST") return refuse(405, "invalid_request", "AADSTS900561: The endpoint only accepts POST requests.");
    const form = new URLSearchParams(await request.text());
    const clientId = form.get("client_id") ?? "";
    const principals = this.options.principals ?? {};
    const principal = Object.hasOwn(principals, clientId) ? principals[clientId] : undefined;
    if (form.get("grant_type") !== "client_credentials")
      return refuse(400, "unsupported_grant_type", "AADSTS70003: The app requested an unsupported grant type.");
    if (!principal || principal.tenantId !== tenant)
      return refuse(400, "unauthorized_client", `AADSTS700016: Application with identifier '${clientId}' was not found in the directory.`);
    if (form.get("scope") !== `${RESOURCE}/.default`)
      return refuse(400, "invalid_scope", "AADSTS70011: The provided request must include a 'scope' input parameter.");
    const secret = form.get("client_secret");
    const assertion = form.get("client_assertion");
    if (secret !== null) {
      if (principal.secret === undefined || secret !== principal.secret)
        return refuse(401, "invalid_client", "AADSTS7000215: Invalid client secret provided.");
    } else if (assertion !== null) {
      const [header, claims, signature] = assertion.split(".");
      const read = <T>(part: string | undefined): T => JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as T;
      let good: boolean;
      try {
        const said = read<{ aud?: string; iss?: string; sub?: string; exp?: number; nbf?: number }>(claims);
        const how = read<{ alg?: string; "x5t#S256"?: string }>(header);
        const certificate = new X509Certificate(principal.certificate ?? "");
        good =
          form.get("client_assertion_type") === "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" &&
          how.alg === "PS256" &&
          how["x5t#S256"] === createHash("sha256").update(certificate.raw).digest().toString("base64url") &&
          said.iss === clientId &&
          said.sub === clientId &&
          said.aud === `${url.origin}${url.pathname}` &&
          (said.exp ?? 0) * 1000 > Date.now() &&
          (said.nbf ?? 0) * 1000 <= Date.now() &&
          verify(
            "sha256",
            Buffer.from(`${header}.${claims}`),
            { key: certificate.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
            Buffer.from(signature ?? "", "base64url"),
          );
      } catch {
        good = false;
      }
      if (!good) return refuse(401, "invalid_client", "AADSTS700027: Client assertion failed signature validation.");
    } else return refuse(401, "invalid_client", "AADSTS7000216: 'client_assertion' or 'client_secret' is required.");

    const seconds = this.options.tokenSeconds ?? 3599;
    // Three parts with dots between, as a token of the directory has: what a client tells it from a personal access token by.
    const token = `${Buffer.from('{"typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify({ appid: clientId, n: this.counter++ })).toString("base64url")}.fake`;
    this.tokens.set(token, principal);
    this.issued.push({ clientId, token, expiresAt: Date.now() + seconds * 1000 });
    return this.json({ token_type: "Bearer", expires_in: seconds, ext_expires_in: seconds, access_token: token });
  }

  private async route(request: Request, url: URL): Promise<Response> {
    const parts = url.pathname
      .split("/")
      .filter((part) => part !== "")
      .map((part) => decodeURIComponent(part));
    if (parts[0] === LOGIN && parts.slice(2).join("/") === "oauth2/v2.0/token") return this.login(request, url, parts[1] ?? "");
    const caller = this.caller(request);
    const query = url.searchParams;
    const method = request.method;
    if (parts.shift()?.toLowerCase() !== this.organization.toLowerCase()) throw new Refused(404, "The organization was not found.");
    const path = parts.join("/");
    const body = async <T>() => (await request.json()) as T;
    const isProject = (value: string | undefined) =>
      value !== undefined && [this.project.toLowerCase(), this.projectId].includes(value.toLowerCase());
    const noProject = () => new Refused(404, "TF200016: The following project does not exist.", "ProjectDoesNotExistWithNameException");

    // --- The organization's own ---
    if (path === "_apis/connectionData") {
      return this.json({ authenticatedUser: { id: this.identity(caller.owner.name), providerDisplayName: caller.owner.name } });
    }
    if (path === "_apis/security/permissionevaluationbatch" && method === "POST") {
      const asked = await body<{ evaluations: Array<{ securityNamespaceId: string; token: string; permissions: number }> }>();
      const granted = caller.owner.permissions ?? ALL_PERMISSIONS;
      return this.json({
        evaluations: asked.evaluations.map((item) => ({ ...item, value: (granted & item.permissions) === item.permissions })),
      });
    }
    if (parts[0] === "_apis" && parts[1] === "projects") {
      if (!isProject(parts[2])) throw noProject();
      if (parts.length === 3) {
        return this.json({ id: this.projectId, name: this.project, visibility: this.options.visibility ?? "private", state: "wellFormed" });
      }
      if (parts[3] === "teams") {
        const all = { [`${this.project} Team`]: this.members, ...this.teams };
        const top = Number(query.get("$top") ?? 100);
        const skip = Number(query.get("$skip") ?? 0);
        if (parts.length === 4) {
          const value = Object.keys(all).map((name) => ({
            id: guid(`team:${name}`),
            name,
            projectName: this.project,
            projectId: this.projectId,
          }));
          return this.json({ value: value.slice(skip, skip + top), count: value.length });
        }
        const team = Object.entries(all).find(([name]) => guid(`team:${name}`) === parts[4] || name === parts[4]);
        if (!team || parts[5] !== "members") throw new Refused(404, "The team does not exist.");
        const value = team[1].map((name) => ({ identity: { id: this.identity(name), displayName: name, uniqueName: name } }));
        return this.json({ value: value.slice(skip, skip + top), count: value.length });
      }
    }

    // --- The project's ---
    if (!isProject(parts[0]) || parts[1] !== "_apis") throw noProject();
    const rest = parts.slice(2);
    if (rest.join("/") === "policy/configurations") return this.json({ value: this.policies, count: this.policies.length });
    if (rest[0] !== "git") throw new Refused(404, "The fake does not serve this.");

    if (rest[1] === "pullrequests") {
      if (rest.length === 2) {
        const creator = query.get("searchCriteria.creatorId")?.toLowerCase();
        const status = (query.get("searchCriteria.status") ?? "active").toLowerCase();
        const top = Number(query.get("$top") ?? 100);
        const skip = Number(query.get("$skip") ?? 0);
        const value = this.pullRequests
          .filter(
            (pull) => (status === "all" || pull.status === status) && (creator === undefined || this.identity(pull.createdBy) === creator),
          )
          .sort((a, b) => b.number - a.number)
          .slice(skip, skip + top)
          .map((pull) => this.pullJson(pull, true));
        return this.json({ value, count: value.length });
      }
      const pull = this.pullRequests.find((item) => String(item.number) === rest[2]);
      if (!pull) throw new Refused(404, "TF401180: The requested pull request was not found.", "GitPullRequestNotFoundException");
      // Asked for across the project, a pull request comes without its labels.
      return this.json(this.pullJson(pull, false));
    }
    if (rest[1] !== "repositories") throw new Refused(404, "The fake does not serve this.");
    if (rest.length === 2) {
      const value = [...this.repositories.values()].map((repository) => this.repositoryJson(repository));
      return this.json({ value, count: value.length });
    }

    const scopeToWrite = () => {
      if (!caller.owner.write) throw new Refused(401, "The token's scope does not allow this.", "UnauthorizedRequestException");
    };
    const repository = this.find(rest[2] as string);
    const part = rest[3]?.toLowerCase();
    // The token's scope is looked at before the repository is: what a question about write access relies on.
    if (method !== "GET" && (part === "refs" || part === "pushes")) scopeToWrite();
    if (!repository) {
      if (method === "POST" && part === "refs") throw new Refused(400, "The request is not valid.");
      throw new Refused(404, "TF401019: The Git repository with name or identifier does not exist.", "GitRepositoryNotFoundException");
    }
    const record = (kind: string, detail?: Record<string, unknown>) =>
      this.writes.push({
        kind,
        repository: repository.name,
        by: caller.owner.name,
        token: caller.token,
        at: Date.now(),
        ...(detail ? { detail } : {}),
      });
    if (rest.length === 3) return this.json(this.repositoryJson(repository));

    if (part === "refs" && method === "GET") {
      const filter = query.get("filter") ?? "";
      const value = [...repository.refs]
        .filter(([name]) => name.slice("refs/".length).startsWith(filter))
        .map(([name, objectId]) => ({ name, objectId, creator: { id: this.identity(repository.creators.get(name) ?? "alice") } }));
      return this.json({ value, count: value.length });
    }
    if (part === "refs" && method === "POST") {
      const updates = await body<Array<{ name: string; oldObjectId: string; newObjectId: string }>>();
      if (!Array.isArray(updates) || updates.length === 0) throw new Refused(400, "The request is not valid.");
      const value = updates.map((update) => {
        const current = repository.refs.get(update.name) ?? ZERO;
        const answer = (success: boolean, updateStatus: string) => ({ ...update, success, updateStatus, repositoryId: repository.id });
        if (update.newObjectId === ZERO) {
          if (current === ZERO) return answer(true, "succeededNonExistentRef");
          if (current !== update.oldObjectId) return answer(false, "staleOldObjectId");
          repository.refs.delete(update.name);
          record("refs", { name: update.name, deleted: true });
          return answer(true, "succeeded");
        }
        if (current !== update.oldObjectId) return answer(false, "staleOldObjectId");
        if (!repository.commits.has(update.newObjectId)) return answer(false, "invalidRefName");
        const forward = current === ZERO || this.ancestors(repository, update.newObjectId).has(current);
        const granted =
          ((caller.owner.permissions ?? ALL_PERMISSIONS) & 8) === 8 || repository.creators.get(update.name) === caller.owner.name;
        if (!forward && !granted) return answer(false, "forcePushRequired");
        if (current === ZERO) repository.creators.set(update.name, caller.owner.name);
        this.moveRef(repository, update.name, update.newObjectId);
        record("refs", { name: update.name, to: update.newObjectId });
        return answer(true, "succeeded");
      });
      return this.json({ value, count: value.length });
    }

    if (part === "commits" && rest[4] !== undefined) {
      const commit = repository.commits.get(rest[4]);
      if (!commit)
        throw new Refused(404, "TF401175: The version descriptor could not be resolved to a version.", "GitCommitDoesNotExistException");
      return this.json({ commitId: commit.sha, treeId: commit.treeId, parents: commit.parents, comment: commit.message });
    }

    if (part === "trees" && rest[4] !== undefined) {
      const commit = [...repository.commits.values()].find((item) => item.treeId === rest[4]);
      if (!commit) throw new Refused(404, "The tree was not found.");
      const directories = new Set<string>();
      for (const path of commit.tree.keys()) {
        const segments = path.split("/");
        for (let depth = 1; depth < segments.length; depth++) directories.add(segments.slice(0, depth).join("/"));
      }
      const treeEntries = [
        ...[...directories].map((path) => ({
          objectId: sha1(`tree:${path}`),
          relativePath: path,
          mode: "40000",
          gitObjectType: "tree",
          size: 0,
        })),
        ...[...commit.tree].map(([path, blob]) => ({
          objectId: gitBlobSha(blob.content),
          relativePath: path,
          mode: blob.mode,
          gitObjectType: blob.mode === "160000" ? "commit" : "blob",
          size: blob.mode === "160000" ? -1 : blob.content.length,
        })),
      ].sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));
      return this.json({ objectId: commit.treeId, treeEntries, size: treeEntries.length });
    }

    if (part === "items") {
      const version = query.get("versionDescriptor.version") ?? "";
      const type = query.get("versionDescriptor.versionType") ?? "branch";
      const sha = type === "commit" ? version : repository.refs.get(`${HEADS}${version}`);
      const commit = sha === undefined ? undefined : repository.commits.get(sha);
      if (!commit)
        throw new Refused(404, "TF401175: The version descriptor could not be resolved to a version.", "GitUnresolvableToCommitException");
      const wanted = (query.get("path") ?? "/").replace(/^\/+/, "");
      if (query.get("$format") === "zip") {
        const entries: ZipEntry[] = [...commit.tree]
          .filter(([path]) => wanted === "" || path.startsWith(`${wanted}/`))
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([path, blob]) => ({ path, content: blob.content }));
        entries.push(...(repository.spec.extraEntries ?? []));
        return new Response(zip(entries), { headers: { "content-type": "application/octet-stream" } });
      }
      const blob = commit.tree.get(wanted);
      if (!blob) throw new Refused(404, "TF401174: The item could not be found in the repository.", "GitItemNotFoundException");
      return this.json({ objectId: gitBlobSha(blob.content), gitObjectType: "blob", commitId: commit.sha, path: `/${wanted}` });
    }

    if (part === "pushes" && method === "POST") {
      const push = await body<{
        refUpdates: Array<{ name: string; oldObjectId: string }>;
        commits: Array<{
          comment: string;
          changes: Array<{ changeType: string; item: { path: string }; newContent?: { content: string; contentType: string } }>;
        }>;
      }>();
      const update = push.refUpdates[0];
      const made = push.commits[0];
      if (!update || !made) throw new Refused(400, "The request is not valid.");
      const current = repository.refs.get(update.name);
      if (current !== undefined && current !== update.oldObjectId) {
        throw new Refused(409, "TF401028: The reference has already been updated by another client.", "GitReferenceStaleException");
      }
      if (current !== undefined && this.protecting(repository, update.name)) {
        throw new Refused(403, "TF402455: Pushes to this branch are not permitted; you must use a pull request.", "GitRefLockedException");
      }
      const base = update.oldObjectId === ZERO ? undefined : repository.commits.get(update.oldObjectId);
      if (update.oldObjectId !== ZERO && !base) throw new Refused(400, "The commit the push is made on does not exist.");
      const tree: Tree = new Map(base?.tree ?? []);
      for (const change of made.changes) {
        const at = change.item.path.replace(/^\/+/, "");
        const kind = change.changeType.toLowerCase();
        if (kind === "delete") {
          if (!tree.delete(at)) throw new Refused(400, `TF401174: The item ${change.item.path} could not be found.`);
          continue;
        }
        if ((kind === "add") === tree.has(at))
          throw new Refused(400, `The path ${change.item.path} ${kind === "add" ? "exists already" : "does not exist"}.`);
        const content = change.newContent;
        if (!content) throw new Refused(400, "A change has no content.");
        const data =
          content.contentType === "base64encoded" ? new Uint8Array(Buffer.from(content.content, "base64")) : bytes(content.content);
        // No mode can be said: a new file is an ordinary one, and a file that is edited stays what it was.
        tree.set(at, { content: data, mode: tree.get(at)?.mode ?? "100644" });
      }
      const commit = this.makeCommit(repository, tree, base ? [base.sha] : [], made.comment, caller.owner.name);
      if (current === undefined) repository.creators.set(update.name, caller.owner.name);
      this.moveRef(repository, update.name, commit.sha);
      record("push", { ref: update.name, sha: commit.sha, files: made.changes.length });
      return this.json(
        {
          commits: [{ commitId: commit.sha }],
          refUpdates: [{ name: update.name, oldObjectId: update.oldObjectId, newObjectId: commit.sha }],
          pushId: this.counter++,
        },
        201,
      );
    }

    if (part === "pullrequests") {
      if (rest.length === 4 && method === "GET") {
        const source = query.get("searchCriteria.sourceRefName");
        const status = (query.get("searchCriteria.status") ?? "active").toLowerCase();
        const value = this.pullRequests
          .filter(
            (pull) =>
              pull.repository === repository.id &&
              (status === "all" || pull.status === status) &&
              (source === null || `${HEADS}${pull.branch}` === source),
          )
          .sort((a, b) => b.number - a.number)
          .map((pull) => this.pullJson(pull, true));
        return this.json({ value, count: value.length });
      }
      if (rest.length === 4 && method === "POST") {
        scopeToWrite();
        const input = await body<{ sourceRefName: string; targetRefName: string; title: string; description?: string }>();
        const head = repository.refs.get(input.sourceRefName);
        if (head === undefined || !repository.refs.has(input.targetRefName))
          throw new Refused(400, "TF401398: The pull request cannot be created: a branch does not exist.");
        if ((input.description ?? "").length > 4000)
          throw new Refused(400, "The description of a pull request is at most 4000 characters.");
        const branch = input.sourceRefName.slice(HEADS.length);
        const base = input.targetRefName.slice(HEADS.length);
        if (
          this.pullRequests.some(
            (pull) => pull.repository === repository.id && pull.status === "active" && pull.branch === branch && pull.base === base,
          )
        ) {
          throw new Refused(
            409,
            "TF401179: An active pull request for the source and target branch already exists.",
            "GitPullRequestExistsException",
          );
        }
        const pull: FakePull = {
          number: this.counter++,
          repository: repository.id,
          title: input.title,
          description: input.description ?? "",
          branch,
          base,
          status: "active",
          createdBy: caller.owner.name,
          creationDate: new Date().toISOString(),
          headSha: head,
          labels: [],
          threads: [],
          iterations: 1,
          pending: this.mergeChecks,
        };
        this.pullRequests.push(pull);
        record("pull.open", { number: pull.number, branch });
        return this.json(this.pullJson(pull, true, true), 201);
      }
      const pull = this.pullRequests.find((item) => item.repository === repository.id && String(item.number) === rest[4]);
      if (!pull) throw new Refused(404, "TF401180: The requested pull request was not found.", "GitPullRequestNotFoundException");
      const sub = rest[5]?.toLowerCase();
      if (sub === undefined && method === "GET") return this.json(this.pullJson(pull, true));
      if (sub === undefined && method === "PATCH") {
        scopeToWrite();
        const change = await body<{ title?: string; description?: string; status?: string }>();
        if (change.description !== undefined && change.description.length > 4000)
          throw new Refused(400, "The description of a pull request is at most 4000 characters.");
        if (change.title !== undefined) pull.title = change.title;
        if (change.description !== undefined) pull.description = change.description;
        if (change.status === "abandoned" && pull.status === "active") {
          this.abandon(pull, caller.owner.name);
          record("pull.close", { number: pull.number });
        } else if (change.status === "completed" && pull.status === "active") {
          this.merge(repository.name, pull.number, caller.owner.name);
          record("pull.complete", { number: pull.number });
        } else {
          record("pull.update", {
            number: pull.number,
            ...(change.title === undefined ? {} : { title: true }),
            ...(change.description === undefined ? {} : { body: true }),
          });
        }
        return this.json(this.pullJson(pull, true));
      }
      if (sub === "labels" && method === "GET") {
        return this.json({ value: pull.labels.map((name) => ({ id: guid(`label:${name}`), name, active: true })) });
      }
      if (sub === "labels" && method === "POST") {
        scopeToWrite();
        const { name } = await body<{ name: string }>();
        if (!pull.labels.includes(name)) pull.labels.push(name);
        record("pull.label", { number: pull.number, label: name });
        return this.json({ id: guid(`label:${name}`), name, active: true });
      }
      if (sub === "threads" && method === "GET") {
        return this.json({
          value: pull.threads.map((thread) => ({
            id: thread.id,
            status: thread.status === 4 ? "closed" : thread.status === undefined ? undefined : "active",
            comments: thread.content === undefined ? [] : [{ id: 1, content: thread.content, author: { id: this.identity(thread.by) } }],
            properties: thread.properties ?? {},
            identities: thread.identities ?? {},
          })),
        });
      }
      if (sub === "threads" && method === "POST") {
        scopeToWrite();
        const input = await body<{ comments: Array<{ content: string }>; status?: number }>();
        const thread: FakeThread = { id: this.counter++, by: caller.owner.name, content: input.comments[0]?.content ?? "" };
        if (input.status !== undefined) thread.status = input.status;
        pull.threads.push(thread);
        record("pull.comment", { number: pull.number });
        return this.json({ id: thread.id }, 200);
      }
      if (sub === "iterations" && rest[6] === undefined) {
        return this.json({ value: Array.from({ length: pull.iterations }, (_, index) => ({ id: index + 1 })) });
      }
      if (sub === "iterations" && rest[7]?.toLowerCase() === "changes") {
        const changeEntries = [...this.changes(repository, pull.headSha, pull.base)].map(([path, blob], index) => {
          const from = this.mergeBase(repository, pull.headSha, pull.base);
          const was = from === undefined ? undefined : repository.commits.get(from)?.tree.get(path);
          const original = was ? { originalObjectId: gitBlobSha(was.content).toUpperCase() } : {};
          // The service names what is there now in upper case, and a file that is gone by where it was.
          if (blob === null)
            return { changeId: index + 1, changeType: "delete", originalPath: `/${path}`, item: { ...original, path: null } };
          return {
            changeId: index + 1,
            changeType: was ? "edit" : "add",
            item: { objectId: gitBlobSha(blob.content).toUpperCase(), ...original, path: `/${path}` },
          };
        });
        return this.json({ changeEntries });
      }
    }
    throw new Refused(404, "The fake does not serve this.");
  }

  /** Whether a blocking policy is in force on a ref: a push to it is then refused. */
  private protecting(repository: Repository, ref: string): boolean {
    return this.policies.some(
      (policy) =>
        policy.isEnabled === true &&
        policy.isBlocking === true &&
        policy.isDeleted !== true &&
        (policy.settings?.scope ?? []).some(
          (scope) =>
            (scope.repositoryId == null || scope.repositoryId === repository.id) &&
            (scope.matchKind === "DefaultBranch" ? ref === `${HEADS}${repository.defaultBranch}` : scope.refName === ref),
        ),
    );
  }

  private repositoryJson(repository: Repository): Record<string, unknown> {
    const web = `${this.server ? this.url : "http://fake"}/${encodeURIComponent(this.organization)}/${encodeURIComponent(this.project)}/_git/${encodeURIComponent(repository.name)}`;
    return {
      id: repository.id,
      name: repository.name,
      project: { id: this.projectId, name: this.project, visibility: this.options.visibility ?? "private", state: "wellFormed" },
      ...(repository.defaultBranch === undefined ? {} : { defaultBranch: `${HEADS}${repository.defaultBranch}` }),
      size: [...repository.commits.values()].length * 100,
      isDisabled: repository.spec.disabled === true,
      isInMaintenance: false,
      ...(repository.spec.fork ? { isFork: true } : {}),
      remoteUrl: web,
      webUrl: web,
    };
  }

  private pullJson(pull: FakePull, withLabels: boolean, fresh = false): Record<string, unknown> {
    const repository = this.repositories.get(pull.repository);
    let mergeStatus = "queued";
    if (pull.status !== "active") mergeStatus = pull.status === "completed" ? "succeeded" : "notSet";
    else if (!fresh && repository) {
      if (pull.pending > 0) pull.pending--;
      else mergeStatus = this.mergeable(repository, pull) ? "succeeded" : "conflicts";
    }
    return {
      pullRequestId: pull.number,
      status: pull.status,
      title: pull.title,
      description: pull.description,
      sourceRefName: `${HEADS}${pull.branch}`,
      targetRefName: `${HEADS}${pull.base}`,
      mergeStatus,
      creationDate: pull.creationDate,
      ...(pull.closedDate === undefined ? {} : { closedDate: pull.closedDate }),
      lastMergeSourceCommit: { commitId: pull.headSha },
      createdBy: { id: this.identity(pull.createdBy), displayName: pull.createdBy },
      // Only a completed pull request says who closed it.
      ...(pull.status === "completed" && pull.closedBy !== undefined ? { closedBy: { id: pull.closedBy } } : {}),
      ...(withLabels ? { labels: pull.labels.map((name) => ({ id: guid(`label:${name}`), name, active: true })) } : {}),
      repository: repository
        ? { id: repository.id, name: repository.name, project: { id: this.projectId, name: this.project } }
        : undefined,
    };
  }
}
