/**
 * Where the server meets the GitHub provider. This is the only module of the server that
 * imports one: everything else is written against `ProviderKit`.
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
import { type Db, reportRateLimit } from "@lanterna-rubra/store";

import { directoryControlSource, providerControlSource } from "./catalog/control.ts";
import type { ConnectionRef, ControlSource, ProviderKit } from "./deps.ts";
import type { GitHubCredentials, ServerSettings } from "./settings.ts";
import { statusClass, type Telemetry } from "./telemetry/index.ts";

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

/** What is told of the requests a kit makes: each one, and each wait for a limit of the provider. */
export interface ProviderObserver {
  onRequest(connectionId: string, request: ObservedRequest): void;
  onWait(connectionId: string, wait: { resource: string; ms: number }): void;
}

/**
 * Count and time what is asked of the provider, and put a span for each request under whatever
 * made it. A span says what kind of request it was and how it was answered — not its address,
 * which names a repository in ways an attribute need not, and never what it carried.
 */
export function providerObserver(telemetry: Telemetry): ProviderObserver {
  const { metrics, tracer } = telemetry;
  return {
    onRequest(connection, request) {
      metrics.providerRequests.inc({ connection, kind: request.kind });
      metrics.providerResponses.inc({ connection, class: request.status === undefined ? "failed" : statusClass(request.status) });
      tracer.record(`provider ${request.kind}`, {
        kind: "client",
        start: request.startedAt,
        end: request.startedAt + request.durationMs,
        attributes: {
          "lr.connection": connection,
          "lr.provider.request": request.kind,
          "http.request.method": request.method,
          "http.response.status_code": request.status,
          "lr.provider.resource": request.resource,
          "lr.provider.remaining": request.remaining,
        },
        ...(request.error !== undefined
          ? { error: "the request got no answer" }
          : request.status !== undefined && request.status >= 500
            ? { error: `HTTP ${request.status}` }
            : {}),
      });
    },
    onWait(connection, wait) {
      metrics.providerWaitSeconds.inc({ connection, reason: "budget" }, wait.ms / 1000);
    },
  };
}

export interface GitHubKitOptions {
  credentials?: GitHubCredentials;
  /** Overrides the API URL of every connection. For GitHub Enterprise Server set it per connection instead. */
  apiUrl?: string;
  onRateLimit?(connectionId: string, limit: RateLimit): void;
  observe?: ProviderObserver;
  fetch?: typeof fetch;
}

/**
 * One kit for an installation whose connections are at more than one provider: each is served by
 * the kit of its provider, and a connection whose provider has none is refused where it is used.
 */
export function kitsByProvider(kits: Readonly<Record<string, ProviderKit>>): ProviderKit {
  const of = (connection: ConnectionRef): ProviderKit => {
    const kit = Object.hasOwn(kits, connection.provider) ? kits[connection.provider] : undefined;
    if (!kit)
      throw new ProviderError(`Connection "${connection.id}" uses provider "${connection.provider}", which this server does not support`);
    return kit;
  };
  return {
    provider: (connection) => of(connection).provider(connection),
    fetchContent: (connection, request) => of(connection).fetchContent(connection, request),
    contentCost: (connection) => of(connection).contentCost?.(connection) ?? 1,
    contentBudget: (connection) => of(connection).contentBudget?.(connection),
    traits: (connection) => of(connection).traits(connection),
  };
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

/**
 * What the requests for the control repo are counted under, where a connection's are counted
 * under its id: they are made before there is any connection, and this is no id a connection can have.
 */
export const CONTROL_REQUESTS = "(control)";

/** The control repo named by `LR_CONTROL_REPO`: a repository at the provider, or a directory. */
export function controlSourceFor(
  settings: Pick<ServerSettings, "controlRepo" | "controlRef" | "github" | "githubApiUrl">,
  fetchImpl?: typeof fetch,
  observe?: ProviderObserver,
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
    ...(observe
      ? {
          onRequest: (request: ObservedRequest) => observe.onRequest(CONTROL_REQUESTS, request),
          onWait: (wait: { resource: string; ms: number }) => observe.onWait(CONTROL_REQUESTS, wait),
        }
      : {}),
  });
  return providerControlSource(provider, reference.fullName, settings.controlRef);
}

/** The ways to sign in that the settings ask for. */
export function signInProvidersFor(settings: ServerSettings): SignInProvider[] {
  if (!settings.githubSignIn) return [];
  return [githubSignIn({ ...settings.githubSignIn, ...(settings.githubApiUrl === undefined ? {} : { apiUrl: settings.githubApiUrl }) })];
}
