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

/** Obtains and renews installation tokens for a GitHub App. Holds the private key; nothing else does. */
export class AppTokens {
  private installation: Promise<string> | undefined;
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

  installationId(): Promise<string> {
    this.installation ??= (async () => {
      if (this.auth.installationId !== undefined) return String(this.auth.installationId);
      for (const path of [`/orgs/${this.owner}/installation`, `/users/${this.owner}/installation`]) {
        const response = await this.client.request("app.installation", path, { token: this.jwt(), expect: [404] });
        if (response.status === 200) return String((await response.json<{ id: number }>()).id);
      }
      throw new ProviderError(`The GitHub App is not installed on "${this.owner}"`, 404);
    })();
    // A failed lookup must not be remembered: the App may be installed a minute later.
    this.installation.catch(() => {
      this.installation = undefined;
    });
    return this.installation;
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

  /** The installation's own token, renewed five minutes before it expires. */
  async installationToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - Date.now() > 5 * 60_000) return this.cached.token;
    this.renewing ??= (async () => {
      try {
        const created = await this.create({});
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
}
