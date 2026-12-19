/**
 * Where the server meets the GitHub provider. This is the only module of the server that
 * imports one: everything else is written against `ProviderKit`.
 */
import { ProviderError, type RateLimit, type ScmProvider, type SignInProvider } from "@lanterna-rubra/core";
import {
  apiUrlForHost,
  contentClient,
  downloadRepository,
  type GitHubClient,
  GitHubProvider,
  githubSignIn,
  parseRepositoryReference,
} from "@lanterna-rubra/provider-github";
import { type Db, reportRateLimit } from "@lanterna-rubra/store";

import { directoryControlSource, providerControlSource } from "./catalog/control.ts";
import type { ConnectionRef, ControlSource, ProviderKit } from "./deps.ts";
import type { GitHubCredentials, ServerSettings } from "./settings.ts";

/**
 * Pass on what a provider says about its limits to the database, where every process of the
 * installation can see it — without writing on every request.
 */
export function rateLimitReporter(db: Db): (connectionId: string, limit: RateLimit) => void {
  const last = new Map<string, number>();
  return (connectionId, limit) => {
    const key = `${connectionId}:${limit.resource}`;
    const low = limit.remaining < limit.limit * 0.05;
    if (!low && Date.now() - (last.get(key) ?? 0) < 5_000) return;
    last.set(key, Date.now());
    void reportRateLimit(db, connectionId, limit.resource, {
      limit: limit.limit,
      remaining: limit.remaining,
      resetAt: limit.resetAt,
    }).catch(() => {});
  };
}

export interface GitHubKitOptions {
  credentials?: GitHubCredentials;
  /** Overrides the API URL of every connection. For GitHub Enterprise Server set it per connection instead. */
  apiUrl?: string;
  onRateLimit?(connectionId: string, limit: RateLimit): void;
  fetch?: typeof fetch;
}

export function githubKit(options: GitHubKitOptions): ProviderKit {
  const providers = new Map<string, ScmProvider>();
  const clients = new Map<string, GitHubClient>();
  const apiUrlOf = (connection: ConnectionRef) => options.apiUrl ?? connection.apiUrl ?? undefined;
  const requireGitHub = (connection: ConnectionRef) => {
    if (connection.provider !== "github")
      throw new ProviderError(
        `Connection "${connection.id}" uses provider "${connection.provider}", which this server does not support yet`,
      );
  };
  return {
    provider(connection) {
      requireGitHub(connection);
      if (!options.credentials)
        throw new ProviderError(
          "This process holds no GitHub credentials (LR_GITHUB_APP_ID and LR_GITHUB_PRIVATE_KEY, or LR_GITHUB_TOKEN)",
        );
      const key = `${connection.id}\n${connection.organization}\n${apiUrlOf(connection) ?? ""}`;
      let provider = providers.get(key);
      if (!provider) {
        const apiUrl = apiUrlOf(connection);
        provider = new GitHubProvider({
          owner: connection.organization,
          auth: options.credentials,
          ...(apiUrl === undefined ? {} : { apiUrl }),
          ...(options.fetch ? { fetch: options.fetch } : {}),
          onRateLimit: (limit) => options.onRateLimit?.(connection.id, limit),
        });
        providers.set(key, provider);
      }
      return provider;
    },
    // GitHub counts a read as one point and a write as five: creating an installation token is a
    // write, the archive download a read. A personal token is not created per repository.
    contentCost: () => (options.credentials?.kind === "app" ? 6 : 1),
    fetchContent(connection, request) {
      requireGitHub(connection);
      const apiUrl = apiUrlOf(connection);
      const key = `${connection.id}\n${apiUrl ?? ""}`;
      let client = clients.get(key);
      if (!client) {
        // No credentials of its own, and it raises instead of waiting when a limit is reached:
        // the worker puts the job aside and pauses the connection for everyone.
        client = contentClient({
          ...(apiUrl === undefined ? {} : { apiUrl }),
          ...(options.fetch ? { fetch: options.fetch } : {}),
          onRateLimit: (limit) => options.onRateLimit?.(connection.id, limit),
        });
        clients.set(key, client);
      }
      const materialize: Parameters<typeof downloadRepository>[3] = { token: request.token };
      if (request.limits !== undefined) materialize.limits = request.limits;
      return downloadRepository(client, { fullName: request.fullName, sha: request.sha }, request.directory, materialize);
    },
  };
}

/** The control repo named by `LR_CONTROL_REPO`: a repository at the provider, or a directory. */
export function controlSourceFor(
  settings: Pick<ServerSettings, "controlRepo" | "controlRef" | "github" | "githubApiUrl">,
  fetchImpl?: typeof fetch,
): ControlSource {
  const location = settings.controlRepo;
  if (location === undefined) throw new Error("LR_CONTROL_REPO is not set");
  if (!/^https?:\/\//i.test(location) && !/^git@/.test(location)) return directoryControlSource(location);
  const reference = parseRepositoryReference(location);
  if (!reference)
    throw new Error(`LR_CONTROL_REPO: "${location}" is not the URL of a repository (https://github.com/<organization>/<repository>)`);
  if (!settings.github)
    throw new Error(
      "LR_CONTROL_REPO names a repository, so GitHub credentials are required (LR_GITHUB_APP_ID and LR_GITHUB_PRIVATE_KEY, or LR_GITHUB_TOKEN)",
    );
  const provider = new GitHubProvider({
    owner: reference.fullName.split("/")[0] as string,
    auth: settings.github,
    apiUrl: settings.githubApiUrl ?? apiUrlForHost(reference.host),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return providerControlSource(provider, reference.fullName, settings.controlRef);
}

/** The ways to sign in that the settings ask for. */
export function signInProvidersFor(settings: ServerSettings): SignInProvider[] {
  if (!settings.githubSignIn) return [];
  return [githubSignIn({ ...settings.githubSignIn, ...(settings.githubApiUrl === undefined ? {} : { apiUrl: settings.githubApiUrl }) })];
}
