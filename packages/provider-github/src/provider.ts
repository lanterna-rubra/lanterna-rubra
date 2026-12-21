import {
  type AttributeValue,
  type MaterializeOptions,
  type MaterializeResult,
  type NormalizedSettings,
  type OrgDirectory,
  type ProviderCapabilities,
  ProviderError,
  type ProviderRepository,
  type ProviderTraits,
  type ProviderUsage,
  type PullRequest,
  type RepositoryToken,
  type RepositoryWriter,
  type ScmProvider,
  type WriteAccess,
} from "@lanterna-rubra/core";

import { AppTokens, type GitHubAuth, WORKFLOW_PERMISSION, WRITE_PERMISSIONS } from "./auth.ts";
import { GitHubClient, type GitHubClientOptions } from "./client.ts";
import {
  INVENTORY_QUERY,
  type InventoryPage,
  normalizeRepository,
  propertyValue,
  REPOSITORY_QUERY,
  type RepositoryNode,
} from "./inventory.ts";
import { extractTarGz } from "./tar.ts";
import { GitHubWriter, PULL_REQUESTS_QUERY, pullOfNode, type PullRequestNode } from "./writer.ts";

/**
 * What is GitHub's whatever the credentials. A workflow file is changed only with a permission
 * of its own; a body may be 65,536 characters, and the engine keeps well under it.
 */
export const GITHUB_TRAITS: ProviderTraits = {
  guardedPaths: [".github/workflows/"],
  pullRequestBodyLimit: 60_000,
  fileModes: true,
  labels: "listed",
};

export interface GitHubProviderOptions {
  /** The organization (or user) whose repositories the connection covers. */
  owner: string;
  auth: GitHubAuth;
  apiUrl?: string;
  /**
   * Repositories per inventory query; 50 unless set. GitHub answers in about 90 ms per
   * repository and gives up after 10 seconds, so 100 — the most it accepts — fails now and
   * then. A query that fails is repeated with half as many.
   */
  pageSize?: number;
  fetch?: typeof fetch;
  onRateLimit?: GitHubClientOptions["onRateLimit"];
  onRequest?: GitHubClientOptions["onRequest"];
  onWait?: GitHubClientOptions["onWait"];
  whenLimited?: GitHubClientOptions["whenLimited"];
  sleep?: GitHubClientOptions["sleep"];
  maxRetries?: number;
}

/**
 * Download the archive of an exact commit with a token that can read the repository, and
 * extract it. Usable without a provider object: a worker has a token from the broker and
 * nothing else.
 */
export async function downloadRepository(
  client: GitHubClient,
  target: { fullName: string; sha: string },
  directory: string,
  options: MaterializeOptions = {},
): Promise<MaterializeResult> {
  if (!/^[0-9a-f]{40,64}$/.test(target.sha)) throw new ProviderError(`Content is fetched by commit, and "${target.sha}" is not one`);
  const response = await client.request("content.archive", `/repos/${target.fullName}/tarball/${target.sha}`, { token: options.token });
  if (!response.body) throw new ProviderError(`The archive of ${target.fullName}@${target.sha} came back empty`);
  return extractTarGz(response.body, directory, { limits: options.limits });
}

/** A client that can only fetch content with tokens handed to it. For workers. */
export function contentClient(
  options: Pick<GitHubClientOptions, "apiUrl" | "fetch" | "onRateLimit" | "onRequest" | "onWait" | "maxRetries" | "sleep" | "reserve"> = {},
): GitHubClient {
  return new GitHubClient({
    ...options,
    whenLimited: "throw",
    token: () => {
      throw new ProviderError("This client has no credentials of its own; pass a token with the request");
    },
  });
}

export class GitHubProvider implements ScmProvider {
  readonly id = "github" as const;
  readonly capabilities: ProviderCapabilities;
  readonly client: GitHubClient;
  private readonly app: AppTokens | undefined;
  private readonly owner: string;
  private readonly pageSize: number;

  constructor(private readonly options: GitHubProviderOptions) {
    this.owner = options.owner;
    this.pageSize = Math.min(100, Math.max(1, options.pageSize ?? 50));
    const auth = options.auth;
    this.client = new GitHubClient({
      apiUrl: options.apiUrl,
      fetch: options.fetch,
      onRateLimit: options.onRateLimit,
      onRequest: options.onRequest,
      onWait: options.onWait,
      whenLimited: options.whenLimited,
      sleep: options.sleep,
      maxRetries: options.maxRetries,
      token: () => (auth.kind === "token" ? auth.token : (this.app as AppTokens).installationToken()),
    });
    this.app = auth.kind === "app" ? new AppTokens(auth, options.owner, this.client) : undefined;
    // A personal token's commits would be a person's, and every job would hold a token that can write (T4).
    this.capabilities = { ...GITHUB_TRAITS, scopedTokens: auth.kind === "app", customProperties: true, pullRequests: auth.kind === "app" };
  }

  /** Custom property values of every repository, by repository id. One request per hundred repositories. */
  private async customProperties(): Promise<Map<string, Record<string, AttributeValue>>> {
    const out = new Map<string, Record<string, AttributeValue>>();
    interface Row {
      repository_id: number;
      properties: Array<{ property_name: string; value: unknown }>;
    }
    // A user account has no custom properties, and an App may not have been granted them:
    // either way the inventory goes on without.
    for await (const page of this.client.paginate<Row>("inventory.properties", `/orgs/${this.owner}/properties/values?per_page=100`, {
      expect: [403, 404],
    })) {
      for (const row of page) {
        const values: Record<string, AttributeValue> = {};
        for (const property of row.properties ?? []) {
          const value = propertyValue(property.value);
          if (value !== undefined) values[property.property_name] = value;
        }
        out.set(String(row.repository_id), values);
      }
    }
    return out;
  }

  async *listRepositories(): AsyncGenerator<ProviderRepository[], void> {
    const properties = await this.customProperties();
    let after: string | null = null;
    let first = this.pageSize;
    for (;;) {
      let page: InventoryPage;
      try {
        // One retry at this size, for a failure that has nothing to do with the query.
        page = await this.client.graphql<InventoryPage>(
          "inventory.page",
          INVENTORY_QUERY,
          { owner: this.owner, first, after },
          { maxRetries: 1 },
        );
      } catch (error) {
        // The query takes time in proportion to the repositories it asks for, and GitHub stops
        // it after ten seconds (a 502, or errors without data). Ask for fewer, and stay there:
        // what was slow on this page is slow on the next.
        const tooMuch = error instanceof ProviderError && (error.status === undefined || error.status >= 500);
        if (!tooMuch || first === 1) throw error;
        first = Math.ceil(first / 2);
        continue;
      }
      if (!page.repositoryOwner) throw new ProviderError(`"${this.owner}" is not an organization or user this connection can see`, 404);
      const { nodes, pageInfo } = page.repositoryOwner.repositories;
      yield nodes
        .filter((node): node is RepositoryNode => node !== null)
        .map((node) => normalizeRepository(node, properties.get(String(node.databaseId)) ?? {}));
      if (!pageInfo.hasNextPage || pageInfo.endCursor === null) return;
      after = pageInfo.endCursor;
    }
  }

  async getRepository(fullName: string): Promise<ProviderRepository | null> {
    const [owner, name, ...rest] = fullName.split("/");
    if (!owner || !name || rest.length > 0) throw new ProviderError(`"${fullName}" is not an owner/name pair`);
    const data = await this.client.graphql<{ repository: RepositoryNode | null }>("repository.get", REPOSITORY_QUERY, { owner, name });
    if (!data.repository) return null;
    const response = await this.client.request("repository.properties", `/repos/${owner}/${name}/properties/values`, {
      expect: [403, 404],
    });
    const properties: Record<string, AttributeValue> = {};
    if (response.status === 200) {
      for (const property of await response.json<Array<{ property_name: string; value: unknown }>>()) {
        const value = propertyValue(property.value);
        if (value !== undefined) properties[property.property_name] = value;
      }
    }
    return normalizeRepository(data.repository, properties);
  }

  async getSettings(fullName: string): Promise<NormalizedSettings> {
    const repository = await this.getRepository(fullName);
    if (!repository) throw new ProviderError(`Repository ${fullName} was not found`, 404);
    return repository.settings;
  }

  async getDirectorySnapshot(): Promise<OrgDirectory> {
    const members: string[] = [];
    let isOrganization = false;
    for await (const page of this.client.paginate<{ login: string }>("directory.members", `/orgs/${this.owner}/members?per_page=100`, {
      expect: [404],
    })) {
      isOrganization = true;
      for (const member of page) members.push(member.login);
    }
    // A user account is its own only member and has no teams.
    if (!isOrganization) return { members: [this.owner], teams: {} };

    const teams: Record<string, string[]> = {};
    for await (const page of this.client.paginate<{ slug: string }>("directory.teams", `/orgs/${this.owner}/teams?per_page=100`, {
      expect: [403, 404],
    })) {
      for (const team of page) {
        const list: string[] = [];
        for await (const part of this.client.paginate<{ login: string }>(
          "directory.team_members",
          `/orgs/${this.owner}/teams/${team.slug}/members?per_page=100`,
          { expect: [404] },
        )) {
          for (const member of part) list.push(member.login);
        }
        teams[team.slug] = list.sort();
      }
    }
    return { members: members.sort(), teams };
  }

  async resolveCommit(fullName: string, ref: string): Promise<string> {
    const response = await this.client.request("repository.commit", `/repos/${fullName}/commits/${encodeURIComponent(ref)}`, {
      headers: { accept: "application/vnd.github.sha" },
      expect: [404, 422],
    });
    if (response.status !== 200) throw new ProviderError(`"${ref}" does not name a commit in ${fullName}`, response.status);
    return (await response.text()).trim();
  }

  materialize(target: { fullName: string; sha: string }, directory: string, options: MaterializeOptions = {}): Promise<MaterializeResult> {
    return downloadRepository(this.client, target, directory, options);
  }

  async mintToken(fullName: string): Promise<RepositoryToken> {
    const auth = this.options.auth;
    // A personal token cannot be narrowed; it is handed out as it is, and `capabilities` says so.
    if (auth.kind === "token") return { token: auth.token };
    return (this.app as AppTokens).repositoryToken(fullName.slice(fullName.indexOf("/") + 1));
  }

  usage(): ProviderUsage {
    return { requests: { ...this.client.requests }, rateLimits: this.client.rateLimits() };
  }

  /**
   * What the App's installation was granted, asked afresh: a pull request needs `contents` and
   * `pull_requests` at `write`. A personal token never writes.
   */
  async writeAccess(): Promise<WriteAccess> {
    if (!this.app)
      return {
        granted: false,
        missing: [],
        workflows: false,
        reason: "A personal token in place of a GitHub App never writes: fixes are delivered as the App.",
      };
    const { permissions } = await this.app.installation(true);
    const missing = Object.entries(WRITE_PERMISSIONS)
      .filter(([name, level]) => permissions[name] !== level)
      .map(([name]) => `${name}: write`);
    return { granted: missing.length === 0, missing, workflows: permissions[WORKFLOW_PERMISSION] === "write" };
  }

  async openWriter(fullName: string, options: { workflows?: boolean } = {}): Promise<RepositoryWriter> {
    if (!this.app) throw new ProviderError("A personal token in place of a GitHub App never writes");
    const { token } = await this.app.writeToken(fullName.slice(fullName.indexOf("/") + 1), options);
    return new GitHubWriter(this.client, fullName, token);
  }

  private self: Promise<string> | undefined;

  async pullRequests(ids: readonly string[]): Promise<Map<string, PullRequest>> {
    const out = new Map<string, PullRequest>();
    if (ids.length === 0) return out;
    // Who we are, to tell a pull request we closed from one a person closed.
    this.self ??= (this.app as AppTokens | undefined)?.slug();
    this.self?.catch(() => {
      this.self = undefined;
    });
    const self = await this.self?.catch(() => undefined);
    for (let start = 0; start < ids.length; start += 100) {
      const data = await this.client.graphql<{ nodes: Array<PullRequestNode | null> }>("pulls.state", PULL_REQUESTS_QUERY, {
        ids: ids.slice(start, start + 100),
      });
      for (const node of data.nodes ?? []) if (node && typeof node.number === "number") out.set(node.id, pullOfNode(node, self));
    }
    return out;
  }
}

/** `owner/name` from a GitHub repository URL or an `owner/name` pair; undefined when it is neither. */
export function parseRepositoryReference(reference: string): { host?: string; fullName: string } | undefined {
  const pair = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/.exec(reference);
  if (pair) return { fullName: `${pair[1]}/${pair[2]}` };
  let url: URL;
  try {
    url = new URL(reference);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const [owner, name, ...rest] = url.pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (!owner || !name || rest.length > 0) return undefined;
  return { host: url.host, fullName: `${owner}/${name.replace(/\.git$/, "")}` };
}

/** The API base URL that goes with a repository host. */
export function apiUrlForHost(host: string | undefined): string {
  if (host === undefined || host === "github.com" || host === "www.github.com") return "https://api.github.com";
  return `https://${host}/api/v3`;
}
