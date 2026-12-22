/**
 * Where the server meets the GitHub provider: its kit, a control repo that is a repository at
 * GitHub, and sign-in through GitHub.
 */
import { ProviderError, type RateLimit, type ScmProvider, type SignInProvider } from "@lanterna-rubra/core";
import {
  apiUrlForHost,
  contentClient,
  downloadRepository,
  GITHUB_TRAITS,
  type GitHubClient,
  GitHubProvider,
  githubSignIn,
  type ObservedRequest,
  parseRepositoryReference,
} from "@lanterna-rubra/provider-github";

import { providerControlSource } from "./catalog/control.ts";
import { type ConnectionRef, CONTROL_REQUESTS, type ControlSource, type ProviderKit, type ProviderObserver } from "./deps.ts";
import type { GitHubCredentials, ServerSettings } from "./settings.ts";

export interface GitHubKitOptions {
  credentials?: GitHubCredentials;
  /** Overrides the API URL of every connection. For GitHub Enterprise Server set it per connection instead. */
  apiUrl?: string;
  onRateLimit?(connectionId: string, limit: RateLimit): void;
  observe?: ProviderObserver;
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
    traits: () => GITHUB_TRAITS,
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
          ...(options.observe
            ? {
                onRequest: (request: ObservedRequest) => options.observe?.onRequest(connection.id, request),
                onWait: (wait: { resource: string; ms: number }) => options.observe?.onWait(connection.id, wait),
              }
            : {}),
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
          ...(options.observe
            ? {
                onRequest: (request: ObservedRequest) => options.observe?.onRequest(connection.id, request),
                onWait: (wait: { resource: string; ms: number }) => options.observe?.onWait(connection.id, wait),
              }
            : {}),
        });
        clients.set(key, client);
      }
      const materialize: Parameters<typeof downloadRepository>[3] = { token: request.token };
      if (request.limits !== undefined) materialize.limits = request.limits;
      return downloadRepository(client, { fullName: request.fullName, sha: request.sha }, request.directory, materialize);
    },
  };
}

/** The control repo, when `LR_CONTROL_REPO` names a repository at GitHub. */
export function githubControlSource(
  settings: Pick<ServerSettings, "controlRepo" | "controlRef" | "github" | "githubApiUrl">,
  fetchImpl?: typeof fetch,
  observe?: ProviderObserver,
): ControlSource {
  const location = settings.controlRepo as string;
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
    ...(observe
      ? {
          onRequest: (request: ObservedRequest) => observe.onRequest(CONTROL_REQUESTS, request),
          onWait: (wait: { resource: string; ms: number }) => observe.onWait(CONTROL_REQUESTS, wait),
        }
      : {}),
  });
  return providerControlSource(provider, reference.fullName, settings.controlRef);
}

/** Sign-in through GitHub, when the settings ask for it. */
export function githubSignInProviders(settings: ServerSettings): SignInProvider[] {
  if (!settings.githubSignIn) return [];
  return [githubSignIn({ ...settings.githubSignIn, ...(settings.githubApiUrl === undefined ? {} : { apiUrl: settings.githubApiUrl }) })];
}
