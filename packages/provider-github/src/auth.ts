import { createSign } from "node:crypto";

import { ProviderError, type RepositoryToken } from "@lanterna-rubra/core";

export type GitHubAuth =
  { kind: "token"; token: string } | { kind: "app"; appId: string | number; privateKey: string; installationId?: string | number };

const base64url = (input: string | Buffer) => Buffer.from(input).toString("base64url");

/** A JSON Web Token that identifies the App itself. Valid for a few minutes, as GitHub requires. */
export function appJwt(appId: string | number, privateKey: string, now = Date.now()): string {
  const seconds = Math.floor(now / 1000);
  // Issued a minute in the past to tolerate clock drift between this host and GitHub.
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: String(appId) }))}`;
  try {
    return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey).toString("base64url")}`;
  } catch (error) {
    // Never include the key, or anything derived from it, in the message.
    throw new ProviderError(`The GitHub App private key could not be used to sign: ${(error as Error).name}`);
  }
}

interface Requester {
  request(
    kind: string,
    path: string,
    init: { method?: string; body?: unknown; token?: string; expect?: number[] },
  ): Promise<{ status: number; json<T>(): Promise<T> }>;
}

/** An installation of the App: where it is, and what it was granted there. */
export interface Installation {
  id: string;
  /** Permission names and the level granted: `read` or `write`. */
  permissions: Record<string, string>;
}

/** What writing a fix needs, and what changing a workflow file needs on top. */
export const WRITE_PERMISSIONS = { contents: "write", pull_requests: "write" } as const;
export const WORKFLOW_PERMISSION = "workflows";
/** Everything the engine ever reads with the installation's own token. */
const READ_PERMISSIONS = ["metadata", "contents", "administration", "members", "organization_custom_properties", "pull_requests"];

/**
 * Obtains and renews installation tokens for a GitHub App. Holds the private key; nothing else
 * does. Whatever the installation was granted, the token this hands out for everyday use can
 * only read: a token that can write is asked for by name, for one repository at a time.
 */
export class AppTokens {
  private found: Promise<Installation> | undefined;
  private cached: { token: string; expiresAt: number } | undefined;
  private renewing: Promise<string> | undefined;

  constructor(
    private readonly auth: Extract<GitHubAuth, { kind: "app" }>,
    private readonly owner: string,
    private readonly client: Requester,
  ) {}

  private jwt(): string {
    return appJwt(this.auth.appId, this.auth.privateKey);
  }

  /** The installation on the connection's organization. `fresh` asks again: what was granted can change. */
  installation(fresh = false): Promise<Installation> {
    if (fresh) this.found = undefined;
    this.found ??= (async () => {
      const paths =
        this.auth.installationId !== undefined
          ? [`/app/installations/${this.auth.installationId}`]
          : [`/orgs/${this.owner}/installation`, `/users/${this.owner}/installation`];
      for (const path of paths) {
        const response = await this.client.request("app.installation", path, { token: this.jwt(), expect: [404] });
        if (response.status === 200) {
          const body = await response.json<{ id: number; permissions?: Record<string, string> }>();
          return { id: String(body.id), permissions: body.permissions ?? {} };
        }
      }
      throw new ProviderError(`The GitHub App is not installed on "${this.owner}"`, 404);
    })();
    // A failed lookup must not be remembered: the App may be installed a minute later.
    this.found.catch(() => {
      this.found = undefined;
    });
    return this.found;
  }

  async installationId(): Promise<string> {
    return (await this.installation()).id;
  }

  private async create(body: Record<string, unknown>): Promise<{ token: string; expires_at: string }> {
    const id = await this.installationId();
    const response = await this.client.request("app.token", `/app/installations/${id}/access_tokens`, {
      method: "POST",
      body,
      token: this.jwt(),
    });
    return response.json<{ token: string; expires_at: string }>();
  }

  /**
   * The installation's token for reading, renewed five minutes before it expires. It carries
   * what the engine reads at the level `read`, and nothing at `write` — so that a process which
   * lists repositories cannot change one, whatever the App was given.
   */
  async installationToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - Date.now() > 5 * 60_000) return this.cached.token;
    this.renewing ??= (async () => {
      try {
        const { permissions } = await this.installation();
        // What the engine reads, as far as the installation was granted it.
        const readOnly = Object.fromEntries(READ_PERMISSIONS.filter((name) => name in permissions).map((name) => [name, "read"]));
        const created = await this.create(Object.keys(readOnly).length > 0 ? { permissions: readOnly } : {});
        this.cached = { token: created.token, expiresAt: Date.parse(created.expires_at) };
        return created.token;
      } finally {
        this.renewing = undefined;
      }
    })();
    return this.renewing;
  }

  /** A token that can read one repository and nothing else. */
  async repositoryToken(repositoryName: string): Promise<RepositoryToken> {
    const created = await this.create({ repositories: [repositoryName], permissions: { contents: "read", metadata: "read" } });
    return { token: created.token, expiresAt: created.expires_at };
  }

  /** A token that can commit and open pull requests in one repository, and nothing anywhere else. */
  async writeToken(repositoryName: string, options: { workflows?: boolean } = {}): Promise<RepositoryToken> {
    const permissions: Record<string, string> = { ...WRITE_PERMISSIONS, metadata: "read" };
    if (options.workflows) permissions[WORKFLOW_PERMISSION] = "write";
    const created = await this.create({ repositories: [repositoryName], permissions });
    return { token: created.token, expiresAt: created.expires_at };
  }

  /** The App's own name at GitHub: what its pull requests and commits are signed with. */
  async slug(): Promise<string> {
    const response = await this.client.request("app.self", "/app", { token: this.jwt() });
    return (await response.json<{ slug: string }>()).slug;
  }
}
