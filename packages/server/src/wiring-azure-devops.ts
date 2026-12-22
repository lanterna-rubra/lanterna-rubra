/**
 * Where the server meets the Azure DevOps provider: its kit, and a control repo that is a
 * repository at Azure DevOps.
 */
import { ProviderError, type RateLimit, type ScmProvider } from "@lanterna-rubra/core";
import {
  AZURE_DEVOPS_TRAITS,
  type AzureDevOpsClient,
  type AzureDevOpsCredential,
  AzureDevOpsProvider,
  contentClient,
  downloadRepository,
  isAzureDevOpsUrl,
  parseRepositoryReference,
  personalAccessToken,
  servicePrincipal,
} from "@lanterna-rubra/provider-azure-devops";

import { providerControlSource } from "./catalog/control.ts";
import { type ConnectionRef, CONTROL_REQUESTS, type ControlSource, type ProviderKit, type ProviderObserver } from "./deps.ts";
import type { AzureDevOpsCredentials, ServerSettings } from "./settings.ts";

/**
 * What requests are authorized with, from what the settings hold. A service principal's token
 * is kept by what this returns, so one is made for a process and shared by its connections.
 */
export function azureDevOpsCredential(
  credentials: AzureDevOpsCredentials,
  options: { loginUrl?: string | undefined; fetch?: typeof fetch | undefined } = {},
): AzureDevOpsCredential {
  if (credentials.kind === "token") return personalAccessToken(credentials.token);
  return servicePrincipal({
    tenantId: credentials.tenantId,
    clientId: credentials.clientId,
    ...(credentials.clientSecret === undefined ? {} : { clientSecret: credentials.clientSecret }),
    ...(credentials.certificate === undefined ? {} : { certificate: credentials.certificate }),
    ...(options.loginUrl === undefined ? {} : { authority: options.loginUrl }),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}

export interface AzureDevOpsKitOptions {
  /** What everything is asked with. Absent in a process that is handed a token for each job. */
  credential?: AzureDevOpsCredential;
  /**
   * Set where the token is not one that writes: why. Asked whether it can write, the
   * connection then answers with this, whatever the token would turn out to reach.
   */
  readOnly?: string;
  /** Where the service is. For tests. */
  baseUrl?: string;
  /** Requests for content in a minute, for a connection whose `pacePerMinute` the control repo does not give. 0: no pacing. For tests. */
  requestsPerMinute?: number;
  onRateLimit?(connectionId: string, limit: RateLimit): void;
  observe?: ProviderObserver;
  fetch?: typeof fetch;
}

/** What fetching the content of one commit asks of the service: its commit, its tree, its archive. */
const CONTENT_REQUESTS = 3;

/** Azure DevOps slows an identity down by what it used in a sliding window; 600 requests a minute stay well inside it. */
export const DEFAULT_REQUESTS_PER_MINUTE = 600;

export function azureDevOpsKit(options: AzureDevOpsKitOptions): ProviderKit {
  const providers = new Map<string, ScmProvider>();
  const clients = new Map<string, AzureDevOpsClient>();
  const hooks = (connectionId: string) => ({
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    onRateLimit: (limit: RateLimit) => options.onRateLimit?.(connectionId, limit),
    ...(options.observe
      ? {
          onRequest: (request: Parameters<ProviderObserver["onRequest"]>[1]) => options.observe?.onRequest(connectionId, request),
          onWait: (wait: { resource: string; ms: number }) => options.observe?.onWait(connectionId, wait),
        }
      : {}),
  });
  const requireAzureDevOps = (connection: ConnectionRef) => {
    if (connection.provider !== "azure-devops")
      throw new ProviderError(`Connection "${connection.id}" uses provider "${connection.provider}", which is not Azure DevOps`);
  };
  return {
    traits: () => AZURE_DEVOPS_TRAITS,
    provider(connection) {
      requireAzureDevOps(connection);
      // A process that was told why it does not write can say so without a token to ask with.
      if (options.credential === undefined && options.readOnly === undefined)
        throw new ProviderError("This process holds no Azure DevOps credentials (LR_AZURE_DEVOPS_TOKEN, or a service principal)");
      if (connection.project === undefined || connection.project === null || connection.project === "")
        throw new ProviderError(
          `Connection "${connection.id}" names no project: a connection to Azure DevOps covers one project of an organization`,
        );
      const key = `${connection.id}\n${connection.organization}\n${connection.project}`;
      let provider = providers.get(key);
      if (!provider) {
        const real = new AzureDevOpsProvider({
          organization: connection.organization,
          project: connection.project,
          credential: options.credential ?? NO_TOKEN,
          ...hooks(connection.id),
        });
        provider = options.readOnly === undefined ? real : readOnly(real, options.readOnly);
        providers.set(key, provider);
      }
      return provider;
    },
    contentCost: () => CONTENT_REQUESTS,
    // The token is the connection's own, handed over without asking the service anything.
    contentRequests: () => ({ "content.commit": 1, "content.tree": 1, "content.archive": 1 }),
    contentBudget: () => options.requestsPerMinute ?? DEFAULT_REQUESTS_PER_MINUTE,
    fetchContent(connection, request) {
      requireAzureDevOps(connection);
      const key = `${connection.id}\n${connection.organization}`;
      let client = clients.get(key);
      if (!client) {
        // No credentials of its own, and it raises instead of waiting when the service asks for
        // a pause: the worker puts the job aside and holds the connection back for everyone.
        client = contentClient({ organization: connection.organization, ...hooks(connection.id) });
        clients.set(key, client);
      }
      const materialize: Parameters<typeof downloadRepository>[3] = { token: request.token };
      if (request.limits !== undefined) materialize.limits = request.limits;
      return downloadRepository(client, { fullName: request.fullName, sha: request.sha }, request.directory, materialize);
    },
  };
}

/** What a process that was given no token asks with: nothing, and it says so where it is asked to. */
const NO_TOKEN = {
  token: (): string => {
    throw new ProviderError("This process holds no Azure DevOps credentials (LR_AZURE_DEVOPS_WRITE_TOKEN)");
  },
};

/** The same provider, which says it cannot write and why — without asking the service anything. */
function readOnly(provider: ScmProvider, reason: string): ScmProvider {
  return new Proxy(provider, {
    get(target, property, receiver) {
      if (property === "writeAccess") return async () => ({ granted: false, missing: [], workflows: false, reason });
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

type ControlSettings = Pick<ServerSettings, "controlRepo" | "controlRef" | "azureDevOps" | "azureDevOpsUrl" | "azureDevOpsLoginUrl">;

/** Whether `LR_CONTROL_REPO` names a repository at Azure DevOps: the host of the URL says. */
export function isAzureDevOpsControlRepo(location: string, settings: Pick<ServerSettings, "azureDevOpsUrl">): boolean {
  return isAzureDevOpsUrl(location, settings.azureDevOpsUrl);
}

/** The control repo, when `LR_CONTROL_REPO` names a repository at Azure DevOps. */
export function azureDevOpsControlSource(settings: ControlSettings, fetchImpl?: typeof fetch, observe?: ProviderObserver): ControlSource {
  const location = settings.controlRepo as string;
  const reference = parseRepositoryReference(location, settings.azureDevOpsUrl);
  if (!reference)
    throw new Error(
      `LR_CONTROL_REPO: "${location}" is not the URL of a repository (https://dev.azure.com/<organization>/<project>/_git/<repository>)`,
    );
  if (!settings.azureDevOps)
    throw new Error(
      "LR_CONTROL_REPO names a repository at Azure DevOps, so what reads it is required (LR_AZURE_DEVOPS_TOKEN, or a service principal)",
    );
  const [project, name] = reference.fullName.split("/") as [string, string];
  const provider = new AzureDevOpsProvider({
    organization: reference.organization,
    project,
    credential: azureDevOpsCredential(settings.azureDevOps, { loginUrl: settings.azureDevOpsLoginUrl, fetch: fetchImpl }),
    ...(settings.azureDevOpsUrl === undefined ? {} : { baseUrl: settings.azureDevOpsUrl }),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    ...(observe
      ? {
          onRequest: (request: Parameters<ProviderObserver["onRequest"]>[1]) => observe.onRequest(CONTROL_REQUESTS, request),
          onWait: (wait: { resource: string; ms: number }) => observe.onWait(CONTROL_REQUESTS, wait),
        }
      : {}),
  });
  // An address copied from a clone command often ends in `.git`, and a repository's own name
  // may too: the name as it is written is asked for first, and the one without the ending after it.
  const shorter = name.toLowerCase().endsWith(".git") ? `${project}/${name.slice(0, -".git".length)}` : undefined;
  const source = (fullName: string, ref: string | undefined) => providerControlSource(provider, fullName, ref);
  if (shorter === undefined) return source(reference.fullName, settings.controlRef);
  const either = (ref: string | undefined): ControlSource => {
    let found: Promise<string> | undefined;
    const fullName = () =>
      (found ??= provider
        .getRepository(reference.fullName)
        .then(async (exact) => (exact !== null || (await provider.getRepository(shorter)) === null ? reference.fullName : shorter))
        .catch((error: unknown) => {
          found = undefined;
          throw error;
        }));
    return {
      describe: () => source(reference.fullName, ref).describe(),
      at: (other) => either(other),
      resolve: async () => source(await fullName(), ref).resolve(),
    };
  };
  return either(settings.controlRef);
}
