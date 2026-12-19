import { createHash, createVerify } from "node:crypto";

import { FakeGit, type GitFiles } from "./git.ts";
import { type TarEntry, tarGz } from "./tar.ts";

export { type FakeCommit, FakeGit, type FakePull, type FakeWrite } from "./git.ts";
export { type TarEntry, tarGz } from "./tar.ts";

export interface FakeBranchProtection {
  requiredApprovals?: number;
  requiresCodeOwnerReviews?: boolean;
  statusChecks?: string[];
  allowsForcePushes?: boolean;
  allowsDeletions?: boolean;
}

export interface FakeRule {
  type: string;
  parameters?: Record<string, unknown>;
}

export type FakeFiles = Record<string, string | Uint8Array>;

export interface FakeRepositorySpec {
  name: string;
  /** Files of the default branch, or a function that produces them when the archive is asked for. */
  files?: FakeFiles | (() => FakeFiles);
  /** Entries added to the archive as they are: links, special files, hostile paths. */
  extraEntries?: TarEntry[];
  /** Files that are executable. */
  executable?: string[];
  defaultBranch?: string;
  description?: string | null;
  visibility?: "PUBLIC" | "PRIVATE" | "INTERNAL";
  archived?: boolean;
  disabled?: boolean;
  empty?: boolean;
  fork?: boolean;
  topics?: string[];
  languages?: string[];
  properties?: Record<string, string | string[] | null>;
  protection?: FakeBranchProtection | null;
  rules?: FakeRule[];
  pushedAt?: string;
  createdAt?: string;
}

interface FakeRepository extends Required<
  Pick<FakeRepositorySpec, "name" | "defaultBranch" | "visibility" | "archived" | "disabled" | "empty" | "fork" | "topics" | "languages">
> {
  id: number;
  revision: number;
  spec: FakeRepositorySpec;
  pushedAt: string;
  createdAt: string;
}

export interface FakeGitHubOptions {
  /** The organization that owns every repository. */
  owner?: string;
  /** Treat the owner as a user account: no members, teams or custom properties endpoints. */
  ownerIsUser?: boolean;
  /** Requests per window before the fake starts refusing, per resource. */
  rateLimit?: { core?: number; graphql?: number };
  /** Length of the rate limit window. The real one is an hour. */
  rateWindowMs?: number;
  /** Public key the App's JWTs must verify against. Without it any well-formed JWT is accepted. */
  appPublicKey?: string;
  /** Milliseconds each archive download takes, to resemble a network. */
  archiveDelayMs?: number;
  /**
   * The most repositories one inventory query may ask for before it is answered with a 502, as
   * GitHub answers a query it could not finish in ten seconds.
   */
  inventoryTimesOutAbove?: number;
}

interface Failure {
  match: RegExp;
  status: number;
  left: number;
  headers?: Record<string, string>;
}

function hex(input: string, length = 40): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex").slice(0, length);
}

/**
 * A stand-in for the parts of the GitHub API that Lanterna Rubra uses, serving an estate that a
 * test controls: any number of repositories, changes between runs, failures and rate limits.
 * It answers the provider's own queries; it is not a GraphQL implementation.
 */
export class FakeGitHub {
  readonly owner: string;
  /** Requests received, by kind. */
  readonly requests: Record<string, number> = {};
  /** Every request, in order: `METHOD path`. */
  readonly log: string[] = [];
  members: string[] = [];
  teams: Record<string, string[]> = {};
  /** Tokens issued, with the repositories each may reach (undefined: all) and what it may do there. */
  readonly tokens = new Map<string, { repositories?: string[]; permissions: Record<string, string>; expiresAt: number }>();
  /**
   * What the App's installation was granted. As an installation that only reads has it; a test
   * in which fixes are delivered sets `contents` and `pull_requests` to `write`.
   */
  installationPermissions: Record<string, string> = {
    metadata: "read",
    contents: "read",
    administration: "read",
    members: "read",
    organization_custom_properties: "read",
  };
  /** The App's name: its commits and pull requests are by `<appSlug>[bot]`. */
  appSlug = "lanterna-rubra";
  /** Branches, commits and pull requests; what people do to them; and every request that could change something. */
  readonly git: FakeGit;
  /** The time pull requests are stamped with. The system clock, unless a test moves time. */
  clock: () => Date = () => new Date();
  private readonly history = new Map<string, { files: FakeFiles | (() => FakeFiles); executable: string[]; parent?: string }>();
  /** Tokens accepted without having been issued here: personal tokens. */
  readonly personalTokens = new Set<string>(["fake-personal-token"]);
  /**
   * Sign-in with the App: its client credentials and registered callback URLs, and the account
   * that "is at the keyboard" — the stand-in approves at once, as a person who clicks Authorize.
   * `approves: false` plays a person who clicks Cancel.
   */
  oauth: {
    clientId: string;
    clientSecret: string;
    callbackUrls: string[];
    user: { id: number; login: string; name?: string | null; email?: string | null; avatar_url?: string };
    approves: boolean;
  } = {
    clientId: "Iv1.fakeclientid",
    clientSecret: "fake-client-secret-0123456789",
    callbackUrls: [],
    user: { id: 1001, login: "alice", name: "Alice Example", email: null, avatar_url: "https://avatars.example/u/1001" },
    approves: true,
  };
  /** User access tokens that exist now; a revoked one is gone from here and listed in `revokedUserTokens`. */
  readonly userTokens = new Map<string, { id: number; login: string; name?: string | null; email?: string | null; avatar_url?: string }>();
  readonly revokedUserTokens: string[] = [];
  private readonly codes = new Map<
    string,
    { challenge: string | null; redirectUri: string; user: FakeGitHub["oauth"]["user"]; expiresAt: number }
  >();

  private readonly repositories = new Map<string, FakeRepository>();
  private readonly options: FakeGitHubOptions;
  private readonly used = { core: 0, graphql: 0 };
  private windowStart = Date.now();
  private failures: Failure[] = [];
  private server: ReturnType<typeof Bun.serve> | undefined;
  private nextId = 1000;
  private nextToken = 1;
  /** The busiest second seen, by resource: what a real secondary rate limit would look at. */
  peakPerSecond = 0;
  private second = { at: 0, count: 0 };

  constructor(options: FakeGitHubOptions = {}) {
    this.options = options;
    this.owner = options.owner ?? "acme";
    // The slug is read when it is asked for, so a test may change it.
    const appSlug = () => this.appSlug;
    const filesOf = (files: FakeFiles | (() => FakeFiles) | undefined): GitFiles => (typeof files === "function" ? files() : (files ?? {}));
    this.git = new FakeGit({
      owner: this.owner,
      get appSlug() {
        return appSlug();
      },
      repository: (name) => this.repositories.get(name),
      nameOf: (id) => [...this.repositories.values()].find((repository) => repository.id === id)?.name,
      head: (name) => {
        const repository = this.get(name);
        const parent = repository.revision > 1 ? hex(`${this.owner}/${repository.id}@${repository.revision - 1}`) : undefined;
        return {
          sha: this.headSha(name),
          files: filesOf(repository.spec.files),
          executable: repository.spec.executable ?? [],
          ...(parent === undefined ? {} : { parent }),
        };
      },
      earlier: (name, sha) => {
        const found = this.history.get(`${this.get(name).id}:${sha}`);
        return found
          ? { files: filesOf(found.files), executable: found.executable, ...(found.parent ? { parent: found.parent } : {}) }
          : undefined;
      },
      advance: (name, files) => {
        this.replace(name, files as FakeFiles);
        return this.headSha(name);
      },
      now: () => this.clock(),
    });
  }

  /** Remember what the head of the default branch holds before it moves on. */
  private remember(repository: FakeRepository): void {
    const parent = repository.revision > 1 ? hex(`${this.owner}/${repository.id}@${repository.revision - 1}`) : undefined;
    this.history.set(`${repository.id}:${this.headSha(repository.name)}`, {
      files: repository.spec.files ?? {},
      executable: repository.spec.executable ?? [],
      ...(parent === undefined ? {} : { parent }),
    });
  }

  /** A new commit on the default branch that holds exactly these files. */
  private replace(name: string, files: FakeFiles): void {
    const repository = this.get(name);
    this.remember(repository);
    repository.spec.files = files;
    repository.revision++;
    repository.empty = false;
    repository.pushedAt = new Date(Date.parse(repository.pushedAt) + 60_000).toISOString();
  }

  // -------------------------------------------------------------------------------------------
  // The estate
  // -------------------------------------------------------------------------------------------

  addRepository(spec: FakeRepositorySpec): this {
    this.repositories.set(spec.name, {
      id: this.nextId++,
      revision: 1,
      spec: { ...spec },
      name: spec.name,
      defaultBranch: spec.defaultBranch ?? "main",
      visibility: spec.visibility ?? "PRIVATE",
      archived: spec.archived ?? false,
      disabled: spec.disabled ?? false,
      empty: spec.empty ?? false,
      fork: spec.fork ?? false,
      topics: spec.topics ?? [],
      languages: spec.languages ?? [],
      pushedAt: spec.pushedAt ?? "2026-12-01T00:00:00Z",
      createdAt: spec.createdAt ?? "2024-01-01T00:00:00Z",
    });
    return this;
  }

  private get(name: string): FakeRepository {
    const repository = this.repositories.get(name);
    if (!repository) throw new Error(`The fake has no repository "${name}"`);
    return repository;
  }

  get size(): number {
    return this.repositories.size;
  }

  repositoryId(name: string): string {
    return String(this.get(name).id);
  }

  headSha(name: string): string {
    const repository = this.get(name);
    return hex(`${this.owner}/${repository.id}@${repository.revision}`);
  }

  /** A new commit on the default branch: changed or removed files (`null` removes). */
  push(name: string, changes: Record<string, string | Uint8Array | null> = {}, pushedAt?: string): string {
    const repository = this.get(name);
    const current = typeof repository.spec.files === "function" ? repository.spec.files() : { ...(repository.spec.files ?? {}) };
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) delete current[path];
      else current[path] = content;
    }
    this.remember(repository);
    repository.spec.files = current;
    repository.revision++;
    repository.empty = false;
    repository.pushedAt = pushedAt ?? new Date(Date.parse(repository.pushedAt) + 60_000).toISOString();
    return this.headSha(name);
  }

  /** Change settings without touching content. */
  update(name: string, changes: Partial<Omit<FakeRepositorySpec, "name" | "files">>): void {
    const repository = this.get(name);
    Object.assign(repository.spec, changes);
    for (const key of [
      "defaultBranch",
      "visibility",
      "archived",
      "disabled",
      "empty",
      "fork",
      "topics",
      "languages",
      "pushedAt",
    ] as const) {
      if (changes[key] !== undefined) (repository as unknown as Record<string, unknown>)[key] = changes[key];
    }
  }

  rename(from: string, to: string): void {
    const repository = this.get(from);
    this.repositories.delete(from);
    repository.name = to;
    repository.spec.name = to;
    this.repositories.set(to, repository);
  }

  remove(name: string): void {
    this.repositories.delete(name);
  }

  // -------------------------------------------------------------------------------------------
  // Faults
  // -------------------------------------------------------------------------------------------

  /** Answer the next `times` requests whose "METHOD path" matches with `status`. */
  failNext(match: RegExp, status: number, times = 1, headers?: Record<string, string>): void {
    this.failures.push({ match, status, left: times, headers });
  }

  clearFailures(): void {
    this.failures = [];
  }

  resetCounters(): void {
    for (const key of Object.keys(this.requests)) delete this.requests[key];
    this.log.length = 0;
    this.peakPerSecond = 0;
  }

  /** Start a fresh rate limit window now. */
  resetRateLimit(): void {
    this.used.core = 0;
    this.used.graphql = 0;
    this.windowStart = Date.now();
  }

  get rateUsed(): { core: number; graphql: number } {
    return { ...this.used };
  }

  totalRequests(): number {
    return Object.values(this.requests).reduce((sum, count) => sum + count, 0);
  }

  // -------------------------------------------------------------------------------------------
  // The server
  // -------------------------------------------------------------------------------------------

  get url(): string {
    if (!this.server) throw new Error("The fake is not started");
    return `http://127.0.0.1:${this.server.port}`;
  }

  start(): this {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => this.handle(request), idleTimeout: 60 });
    return this;
  }

  async stop(): Promise<void> {
    await this.server?.stop(true);
    this.server = undefined;
  }

  private count(kind: string): void {
    this.requests[kind] = (this.requests[kind] ?? 0) + 1;
    const second = Math.floor(Date.now() / 1000);
    if (this.second.at !== second) this.second = { at: second, count: 0 };
    this.second.count++;
    this.peakPerSecond = Math.max(this.peakPerSecond, this.second.count);
  }

  private window(): number {
    const length = this.options.rateWindowMs ?? 3_600_000;
    if (Date.now() - this.windowStart >= length) this.resetRateLimit();
    return this.windowStart + length;
  }

  private rateHeaders(resource: "core" | "graphql"): Record<string, string> {
    const limit = this.options.rateLimit?.[resource] ?? 5000;
    return {
      "x-ratelimit-limit": String(limit),
      "x-ratelimit-remaining": String(Math.max(0, limit - this.used[resource])),
      "x-ratelimit-reset": String(Math.ceil(this.window() / 1000)),
      "x-ratelimit-resource": resource,
    };
  }

  private json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  }

  /** Charge the request to a resource; a response when the budget is gone. */
  private charge(resource: "core" | "graphql", cost = 1): Response | undefined {
    this.window();
    const limit = this.options.rateLimit?.[resource] ?? 5000;
    if (this.used[resource] + cost > limit) {
      this.count("rate_limited");
      return this.json({ message: `API rate limit exceeded for ${resource}` }, 403, {
        ...this.rateHeaders(resource),
        "x-ratelimit-remaining": "0",
      });
    }
    this.used[resource] += cost;
    return undefined;
  }

  /**
   * The web application flow of a GitHub App, as docs.github.com describes it: authorize,
   * exchange the code (with PKCE), ask who the user is, revoke the token.
   */
  private async signIn(request: Request, url: URL): Promise<Response | undefined> {
    const path = url.pathname;
    if (request.method === "GET" && path === "/login/oauth/authorize") {
      this.count("oauth.authorize");
      const redirectUri = url.searchParams.get("redirect_uri") ?? this.oauth.callbackUrls[0];
      // GitHub shows an error page of its own, and sends nobody anywhere, for a client or a callback it does not know.
      if (url.searchParams.get("client_id") !== this.oauth.clientId) return new Response("Not Found", { status: 404 });
      if (redirectUri === undefined || !this.oauth.callbackUrls.includes(redirectUri))
        return new Response("The redirect_uri is not associated with this application.", { status: 400 });
      const method = url.searchParams.get("code_challenge_method");
      if (method !== null && method !== "S256") return new Response("Only S256 is supported.", { status: 400 });
      const back = new URL(redirectUri);
      const state = url.searchParams.get("state");
      if (state !== null) back.searchParams.set("state", state);
      if (!this.oauth.approves) {
        back.searchParams.set("error", "access_denied");
        back.searchParams.set("error_description", "The user has denied your application access.");
      } else {
        const code = hex(`code:${this.nextToken++}:${Math.random()}`).slice(0, 20);
        this.codes.set(code, {
          challenge: url.searchParams.get("code_challenge"),
          redirectUri,
          user: { ...this.oauth.user },
          expiresAt: Date.now() + 600_000,
        });
        back.searchParams.set("code", code);
      }
      return new Response(null, { status: 302, headers: { location: back.toString() } });
    }
    if (request.method === "POST" && path === "/login/oauth/access_token") {
      this.count("oauth.token");
      const body = (await request.json().catch(() => ({}))) as Record<string, string | undefined>;
      // As GitHub does: a refusal is a 200 with an `error` in it.
      const refuse = (error: string, description: string) => this.json({ error, error_description: description }, 200);
      if (body.client_id !== this.oauth.clientId || body.client_secret !== this.oauth.clientSecret)
        return refuse("incorrect_client_credentials", "The client_id and/or client_secret passed are incorrect.");
      const issued = body.code === undefined ? undefined : this.codes.get(body.code);
      // A code works once.
      if (body.code !== undefined) this.codes.delete(body.code);
      if (!issued || issued.expiresAt < Date.now()) return refuse("bad_verification_code", "The code passed is incorrect or expired.");
      if (body.redirect_uri !== undefined && body.redirect_uri !== issued.redirectUri)
        return refuse("redirect_uri_mismatch", "The redirect_uri MUST match the registered callback URL for this application.");
      if (issued.challenge !== null) {
        const verifier = body.code_verifier ?? "";
        if (createHash("sha256").update(verifier).digest("base64url") !== issued.challenge)
          return refuse("bad_verification_code", "The code_verifier does not match the code_challenge.");
      }
      const token = `ghu_fake${String(this.nextToken++).padStart(6, "0")}`;
      this.userTokens.set(token, issued.user);
      return this.json({ access_token: token, expires_in: 28_800, scope: "", token_type: "bearer" }, 200);
    }
    const bearer = (request.headers.get("authorization") ?? "").replace(/^(Bearer|token)\s+/i, "");
    if (request.method === "GET" && path === "/user" && bearer.startsWith("ghu_")) {
      this.count("oauth.user");
      const user = this.userTokens.get(bearer);
      if (!user) return this.json({ message: "Bad credentials" }, 401);
      return this.json({ node_id: `U_${user.id}`, name: null, email: null, avatar_url: "", ...user }, 200);
    }
    const revoke = /^\/applications\/([^/]+)\/token$/.exec(path);
    if (request.method === "DELETE" && revoke) {
      this.count("oauth.revoke");
      const expected = `Basic ${Buffer.from(`${this.oauth.clientId}:${this.oauth.clientSecret}`).toString("base64")}`;
      if (revoke[1] !== this.oauth.clientId || request.headers.get("authorization") !== expected)
        return this.json({ message: "Bad credentials" }, 401);
      const body = (await request.json().catch(() => ({}))) as { access_token?: string };
      if (body.access_token === undefined || !this.userTokens.delete(body.access_token))
        return this.json({ message: "Validation Failed" }, 422);
      this.revokedUserTokens.push(body.access_token);
      return new Response(null, { status: 204 });
    }
    return undefined;
  }

  private authorize(
    request: Request,
  ): { kind: "jwt" } | { kind: "token"; token: string; repositories?: string[]; permissions?: Record<string, string> } | undefined {
    const value = request.headers.get("authorization") ?? "";
    const token = value.replace(/^(Bearer|token)\s+/i, "");
    if (token.split(".").length === 3) {
      const [head, payload, signature] = token.split(".") as [string, string, string];
      if (this.options.appPublicKey) {
        const ok = createVerify("RSA-SHA256")
          .update(`${head}.${payload}`)
          .verify(this.options.appPublicKey, Buffer.from(signature, "base64url"));
        if (!ok) return undefined;
      }
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { exp: number; iat: number };
      const now = Date.now() / 1000;
      // GitHub rejects tokens that live longer than ten minutes or are not valid yet.
      if (claims.exp < now || claims.iat > now || claims.exp - claims.iat > 600) return undefined;
      return { kind: "jwt" };
    }
    if (this.personalTokens.has(token)) return { kind: "token", token };
    const issued = this.tokens.get(token);
    if (!issued || issued.expiresAt < Date.now()) return undefined;
    return { kind: "token", token, repositories: issued.repositories, permissions: issued.permissions };
  }

  private node(repository: FakeRepository): Record<string, unknown> {
    const spec = repository.spec;
    const protection = spec.protection;
    return {
      databaseId: repository.id,
      name: repository.name,
      nameWithOwner: `${this.owner}/${repository.name}`,
      url: `https://github.com/${this.owner}/${repository.name}`,
      description: spec.description ?? null,
      homepageUrl: null,
      owner: { login: this.owner },
      isArchived: repository.archived,
      isDisabled: repository.disabled,
      isEmpty: repository.empty,
      isFork: repository.fork,
      visibility: repository.visibility,
      createdAt: repository.createdAt,
      pushedAt: repository.empty ? null : repository.pushedAt,
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
      autoMergeAllowed: false,
      deleteBranchOnMerge: false,
      hasIssuesEnabled: true,
      hasWikiEnabled: false,
      hasProjectsEnabled: false,
      hasDiscussionsEnabled: false,
      repositoryTopics: { nodes: repository.topics.map((name) => ({ topic: { name } })) },
      languages: { nodes: repository.languages.map((name) => ({ name })) },
      defaultBranchRef: repository.empty
        ? null
        : {
            name: repository.defaultBranch,
            target: { oid: this.headSha(repository.name) },
            branchProtectionRule: protection
              ? {
                  pattern: repository.defaultBranch,
                  requiresApprovingReviews: protection.requiredApprovals !== undefined,
                  requiredApprovingReviewCount: protection.requiredApprovals ?? null,
                  requiresCodeOwnerReviews: protection.requiresCodeOwnerReviews ?? false,
                  requiresStatusChecks: (protection.statusChecks?.length ?? 0) > 0,
                  requiredStatusCheckContexts: protection.statusChecks ?? [],
                  allowsForcePushes: protection.allowsForcePushes ?? false,
                  allowsDeletions: protection.allowsDeletions ?? false,
                  requiresLinearHistory: false,
                  requiresCommitSignatures: false,
                  isAdminEnforced: false,
                }
              : null,
            rules: { nodes: (spec.rules ?? []).map((rule) => ({ type: rule.type, parameters: rule.parameters ?? null })) },
          },
    };
  }

  private sorted(): FakeRepository[] {
    return [...this.repositories.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  private paged<T>(url: URL, items: T[], headers: Record<string, string>): Response {
    const perPage = Number(url.searchParams.get("per_page") ?? 30);
    const page = Number(url.searchParams.get("page") ?? 1);
    const slice = items.slice((page - 1) * perPage, page * perPage);
    const more = page * perPage < items.length;
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    return this.json(slice, 200, more ? { ...headers, link: `<${next.href}>; rel="next"` } : headers);
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const line = `${request.method} ${path}`;
    this.log.push(line);

    const failure = this.failures.find((item) => item.left > 0 && item.match.test(line));
    if (failure) {
      failure.left--;
      this.count("injected_failure");
      return this.json({ message: "injected failure" }, failure.status, failure.headers);
    }

    const signIn = await this.signIn(request, url);
    if (signIn) return signIn;

    const who = this.authorize(request);
    if (!who) {
      this.count("unauthorized");
      return this.json({ message: "Bad credentials" }, 401);
    }

    // --- App endpoints (authenticated as the App itself) --------------------------------------
    const installation = /^\/(orgs|users)\/([^/]+)\/installation$/.exec(path);
    if (installation) {
      this.count("app.installation");
      if (who.kind !== "jwt") return this.json({ message: "A JSON web token could not be decoded" }, 401);
      const isUser = this.options.ownerIsUser === true;
      if (installation[2] !== this.owner || (installation[1] === "orgs") === isUser) return this.json({ message: "Not Found" }, 404);
      return this.json({ id: 77, permissions: { ...this.installationPermissions } }, 200);
    }
    if (request.method === "GET" && path === "/app/installations/77") {
      this.count("app.installation");
      if (who.kind !== "jwt") return this.json({ message: "A JSON web token could not be decoded" }, 401);
      return this.json({ id: 77, permissions: { ...this.installationPermissions } }, 200);
    }
    if (request.method === "GET" && path === "/app") {
      this.count("app.self");
      if (who.kind !== "jwt") return this.json({ message: "A JSON web token could not be decoded" }, 401);
      return this.json({ slug: this.appSlug, permissions: { ...this.installationPermissions } }, 200);
    }
    if (request.method === "POST" && /^\/app\/installations\/77\/access_tokens$/.test(path)) {
      this.count("app.token");
      if (who.kind !== "jwt") return this.json({ message: "A JSON web token could not be decoded" }, 401);
      const body = (await request.json().catch(() => ({}))) as { repositories?: string[]; permissions?: Record<string, string> };
      // A token can be narrower than the installation, never wider.
      const beyond = Object.entries(body.permissions ?? {}).filter(([name, level]) => {
        const granted = this.installationPermissions[name];
        return granted === undefined || (level === "write" && granted !== "write");
      });
      if (beyond.length > 0) return this.json({ message: "The permissions requested are not granted to this installation." }, 422);
      const token = `ghs_fake${String(this.nextToken++).padStart(6, "0")}`;
      const expiresAt = Date.now() + 3_600_000;
      this.tokens.set(token, {
        repositories: body.repositories,
        permissions: body.permissions ?? { ...this.installationPermissions },
        expiresAt,
      });
      return this.json({ token, expires_at: new Date(expiresAt).toISOString() }, 201);
    }
    if (who.kind === "jwt") return this.json({ message: "This endpoint needs an installation token" }, 401);

    // --- GraphQL -------------------------------------------------------------------------------
    if (request.method === "POST" && path === "/graphql") {
      const body = (await request.json()) as { query: string; variables: Record<string, unknown> };
      const rate = () => {
        const headers = this.rateHeaders("graphql");
        return {
          cost: 1,
          limit: Number(headers["x-ratelimit-limit"]),
          remaining: Number(headers["x-ratelimit-remaining"]),
          resetAt: new Date(Number(headers["x-ratelimit-reset"]) * 1000).toISOString(),
        };
      };
      if (body.query.includes("query Inventory")) {
        this.count("graphql.inventory");
        const first = Number(body.variables.first ?? 100);
        if (first > (this.options.inventoryTimesOutAbove ?? Infinity)) {
          this.count("graphql.timeout");
          return this.json({ message: "Server Error" }, 502);
        }
        // Three nested connections per repository: about three points per hundred repositories.
        const refused = this.charge("graphql", Math.max(1, Math.round((first * 3 + 1) / 100)));
        if (refused) return refused;
        if (body.variables.owner !== this.owner) return this.json({ data: { rateLimit: rate(), repositoryOwner: null } }, 200);
        const all = this.sorted().filter((repository) => !who.repositories || who.repositories.includes(repository.name));
        const start = body.variables.after ? Number(Buffer.from(String(body.variables.after), "base64").toString()) : 0;
        const nodes = all.slice(start, start + first).map((repository) => this.node(repository));
        const end = start + nodes.length;
        return this.json(
          {
            data: {
              rateLimit: rate(),
              repositoryOwner: {
                __typename: this.options.ownerIsUser ? "User" : "Organization",
                repositories: {
                  pageInfo: { hasNextPage: end < all.length, endCursor: nodes.length ? Buffer.from(String(end)).toString("base64") : null },
                  nodes,
                },
              },
            },
          },
          200,
          this.rateHeaders("graphql"),
        );
      }
      if (body.query.includes("query Repository")) {
        this.count("graphql.repository");
        const refused = this.charge("graphql");
        if (refused) return refused;
        const repository = body.variables.owner === this.owner ? this.repositories.get(String(body.variables.name)) : undefined;
        return this.json(
          { data: { rateLimit: rate(), repository: repository ? this.node(repository) : null } },
          200,
          this.rateHeaders("graphql"),
        );
      }
      if (body.query.includes("query PullRequests")) {
        this.count("graphql.pull_requests");
        // A hundred pull requests by id cost one point.
        const refused = this.charge("graphql");
        if (refused) return refused;
        const readable = who.permissions === undefined || who.permissions.pull_requests !== undefined;
        const nodes = (body.variables.ids as string[]).map((id) => (readable ? (this.git.node(id) ?? null) : null));
        return this.json({ data: { rateLimit: rate(), nodes } }, 200, this.rateHeaders("graphql"));
      }
      return this.json({ errors: [{ message: "The fake does not know this query" }] }, 200);
    }

    // --- REST ----------------------------------------------------------------------------------
    const refused = this.charge("core");
    if (refused) return refused;
    const headers = this.rateHeaders("core");
    const org = /^\/orgs\/([^/]+)\/(.+)$/.exec(path);
    if (org) {
      if (org[1] !== this.owner || this.options.ownerIsUser) {
        this.count("rest.not_found");
        return this.json({ message: "Not Found" }, 404, headers);
      }
      if (org[2] === "properties/values") {
        this.count("rest.properties");
        const rows = this.sorted().map((repository) => ({
          repository_id: repository.id,
          repository_name: repository.name,
          repository_full_name: `${this.owner}/${repository.name}`,
          properties: Object.entries(repository.spec.properties ?? {}).map(([property_name, value]) => ({ property_name, value })),
        }));
        return this.paged(url, rows, headers);
      }
      if (org[2] === "members") {
        this.count("rest.members");
        return this.paged(
          url,
          this.members.map((login) => ({ login })),
          headers,
        );
      }
      if (org[2] === "teams") {
        this.count("rest.teams");
        return this.paged(
          url,
          Object.keys(this.teams)
            .sort()
            .map((slug) => ({ slug })),
          headers,
        );
      }
      const team = /^teams\/([^/]+)\/members$/.exec(org[2] as string);
      if (team) {
        this.count("rest.team_members");
        const members = this.teams[team[1] as string];
        if (!members) return this.json({ message: "Not Found" }, 404, headers);
        return this.paged(
          url,
          members.map((login) => ({ login })),
          headers,
        );
      }
    }

    const repo = /^\/repos\/([^/]+)\/([^/]+)\/(.+)$/.exec(path);
    if (repo) {
      const repository = repo[1] === this.owner ? this.repositories.get(repo[2] as string) : undefined;
      const allowed = who.repositories === undefined || who.repositories.includes(repo[2] as string);
      if (!repository || !allowed) {
        this.count("rest.not_found");
        return this.json({ message: "Not Found" }, 404, headers);
      }
      if (repo[3] === "properties/values") {
        this.count("rest.repository_properties");
        return this.json(
          Object.entries(repository.spec.properties ?? {}).map(([property_name, value]) => ({ property_name, value })),
          200,
          headers,
        );
      }
      const commit = /^commits\/(.+)$/.exec(repo[3] as string);
      if (commit) {
        this.count("rest.commit");
        const ref = decodeURIComponent(commit[1] as string);
        const head = this.headSha(repository.name);
        if (repository.empty || (ref !== repository.defaultBranch && ref !== head && ref !== "HEAD"))
          return this.json({ message: "No commit found for SHA" }, 422, headers);
        return new Response(head, { status: 200, headers });
      }
      const tarball = /^tarball\/(.+)$/.exec(repo[3] as string);
      if (tarball) {
        this.count("rest.tarball");
        const sha = tarball[1] as string;
        if (sha !== this.headSha(repository.name)) return this.json({ message: "Not Found" }, 404, headers);
        if (this.options.archiveDelayMs) await Bun.sleep(this.options.archiveDelayMs);
        const files = typeof repository.spec.files === "function" ? repository.spec.files() : (repository.spec.files ?? {});
        const prefix = `${this.owner}-${repository.name}-${sha.slice(0, 7)}`;
        const entries: TarEntry[] = [{ path: prefix, type: "directory" }];
        const executable = new Set(repository.spec.executable ?? []);
        for (const [file, content] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)))
          entries.push({ path: `${prefix}/${file}`, content, ...(executable.has(file) ? { executable: true } : {}) });
        for (const extra of repository.spec.extraEntries ?? [])
          entries.push({ ...extra, path: extra.path.startsWith("!") ? extra.path.slice(1) : `${prefix}/${extra.path}` });
        return new Response(tarGz(entries, { globalComment: sha }), {
          status: 200,
          headers: { ...headers, "content-type": "application/x-gzip" },
        });
      }
      const written = await this.git.handle(request, repository.name, repo[3] as string, url, {
        token: who.token,
        ...(who.permissions === undefined ? {} : { permissions: who.permissions }),
      });
      if (written) {
        this.count(request.method === "GET" ? "rest.git_read" : "rest.git_write");
        return written.status === 204 ? new Response(null, { status: 204, headers }) : this.json(written.body, written.status, headers);
      }
    }

    this.count("rest.not_found");
    return this.json({ message: "Not Found" }, 404, headers);
  }
}

/** Content of a generated repository: a handful of small files that vary by index. */
export function generatedFiles(index: number): FakeFiles {
  const files: FakeFiles = {
    "src/main.ts": `export const service = ${index};\n`,
    "package.json": `${JSON.stringify({ name: `service-${index}`, version: "1.0.0", license: index % 3 === 0 ? undefined : "MIT" }, null, 2)}\n`,
  };
  if (index % 2 === 0) files["README.md"] = `# service-${index}\n\nGenerated.\n`;
  if (index % 3 !== 0) files.LICENSE = "MIT\n";
  if (index % 4 !== 0) files[".gitignore"] = "node_modules/\n";
  if (index % 5 !== 0) files[".github/workflows/ci.yml"] = "on: push\njobs: {}\n";
  if (index % 6 === 0) files.CODEOWNERS = "* @alice\n";
  return files;
}

/** Fill a fake with `count` repositories whose content and settings vary deterministically. */
export function generateEstate(fake: FakeGitHub, count: number): void {
  for (let index = 0; index < count; index++) {
    fake.addRepository({
      name: `service-${String(index).padStart(5, "0")}`,
      files: () => generatedFiles(index),
      description: index % 7 === 0 ? null : `Service number ${index}`,
      topics: index % 2 === 0 ? ["backend"] : ["frontend"],
      languages: ["TypeScript"],
      protection: index % 3 === 0 ? null : { requiredApprovals: index % 2, statusChecks: ["ci"] },
      archived: index % 50 === 49,
      fork: index % 97 === 96,
      pushedAt: new Date(Date.UTC(2026, 10, 1) - (index % 500) * 86_400_000).toISOString(),
    });
  }
  fake.members = ["alice", "bob", "carol"];
  fake.teams = { platform: ["alice", "bob"], payments: ["carol"] };
}
