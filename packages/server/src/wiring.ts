/**
 * Where the server meets its providers. Each provider has a module of its own —
 * `wiring-github.ts`, `wiring-azure-devops.ts` — which are the only modules of the server that
 * import one; this one chooses between them, and everything else is written against `ProviderKit`.
 */
import { ProviderError, type RateLimit, type SignInProvider } from "@lanterna-rubra/core";
import { type Db, reportRateLimit } from "@lanterna-rubra/store";

import { directoryControlSource } from "./catalog/control.ts";
import { type ConnectionRef, type ControlSource, type ProviderKit, type ProviderObserver } from "./deps.ts";
import type { AzureDevOpsCredentials, ServerSettings } from "./settings.ts";
import { statusClass, type Telemetry } from "./telemetry/index.ts";
import { azureDevOpsControlSource, azureDevOpsCredential, azureDevOpsKit, isAzureDevOpsControlRepo } from "./wiring-azure-devops.ts";
import { githubControlSource, githubKit, githubSignInProviders } from "./wiring-github.ts";

export { CONTROL_REQUESTS, type ProviderObserver } from "./deps.ts";
export { azureDevOpsCredential, azureDevOpsKit, type AzureDevOpsKitOptions } from "./wiring-azure-devops.ts";
export { githubKit, type GitHubKitOptions } from "./wiring-github.ts";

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
    contentRequests: (connection) => of(connection).contentRequests?.(connection) ?? { token: 1, "content.archive": 1 },
    contentBudget: (connection) => of(connection).contentBudget?.(connection),
    traits: (connection) => of(connection).traits(connection),
  };
}

/** What the settings give a kit of each provider, and what every kit is told. */
export interface KitsOptions {
  onRateLimit?(connectionId: string, limit: RateLimit): void;
  observe?: ProviderObserver;
  fetch?: typeof fetch;
}

/**
 * The kit a scheduler reads with: every provider's, each with the credentials that read. A
 * process that is given none — a worker, which is handed a token for each job — has the same
 * kit without them, and can fetch content and nothing else.
 */
const azureCredential = (credentials: AzureDevOpsCredentials, settings: ServerSettings, options: KitsOptions) =>
  azureDevOpsCredential(credentials, { loginUrl: settings.azureDevOpsLoginUrl, fetch: options.fetch });

export function readKit(settings: ServerSettings, withCredentials: boolean, options: KitsOptions = {}): ProviderKit {
  return kitsByProvider({
    github: githubKit({
      ...(withCredentials && settings.github ? { credentials: settings.github } : {}),
      ...(settings.githubApiUrl === undefined ? {} : { apiUrl: settings.githubApiUrl }),
      ...options,
    }),
    "azure-devops": azureDevOpsKit({
      ...(withCredentials && settings.azureDevOps ? { credential: azureCredential(settings.azureDevOps, settings, options) } : {}),
      ...(settings.azureDevOpsUrl === undefined ? {} : { baseUrl: settings.azureDevOpsUrl }),
      requestsPerMinute: settings.azureDevOpsRequestsPerMinute,
      ...options,
    }),
  });
}

/**
 * The kit the remediator writes with, and nothing else holds: GitHub as the App that writes,
 * Azure DevOps with the token that writes. Without that token an Azure DevOps connection is
 * read-only, and says which variable is missing.
 */
export function writeKit(settings: ServerSettings, options: KitsOptions = {}): ProviderKit {
  const github = settings.githubWrite ?? settings.github;
  const azure = settings.azureDevOpsWrite ?? settings.azureDevOps;
  return kitsByProvider({
    github: githubKit({
      ...(github ? { credentials: github } : {}),
      ...(settings.githubApiUrl === undefined ? {} : { apiUrl: settings.githubApiUrl }),
      ...options,
    }),
    "azure-devops": azureDevOpsKit({
      ...(azure === undefined ? {} : { credential: azureCredential(azure, settings, options) }),
      ...(settings.azureDevOpsWrite === undefined
        ? { readOnly: "The remediator was given no token that writes to Azure DevOps (LR_AZURE_DEVOPS_WRITE_TOKEN)." }
        : {}),
      ...(settings.azureDevOpsUrl === undefined ? {} : { baseUrl: settings.azureDevOpsUrl }),
      requestsPerMinute: settings.azureDevOpsRequestsPerMinute,
      ...options,
    }),
  });
}

/**
 * The control repo named by `LR_CONTROL_REPO`: a directory, or a repository at a provider —
 * which one, the host of its URL says.
 */
export function controlSourceFor(
  settings: Pick<ServerSettings, "controlRepo" | "controlRef" | "github" | "githubApiUrl" | "azureDevOps" | "azureDevOpsUrl">,
  fetchImpl?: typeof fetch,
  observe?: ProviderObserver,
): ControlSource {
  const location = settings.controlRepo;
  if (location === undefined) throw new Error("LR_CONTROL_REPO is not set");
  if (!/^https?:\/\//i.test(location) && !/^git@/.test(location)) return directoryControlSource(location);
  if (isAzureDevOpsControlRepo(location, settings)) return azureDevOpsControlSource(settings, fetchImpl, observe);
  return githubControlSource(settings, fetchImpl, observe);
}

/** The ways to sign in that the settings ask for. */
export function signInProvidersFor(settings: ServerSettings): SignInProvider[] {
  return githubSignInProviders(settings);
}
