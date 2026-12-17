/**
 * The only way the UI talks to the server. Every request is one of {@link OPERATIONS}, and each of
 * those is an operation of the server's OpenAPI document — a test holds that. There are no
 * endpoints of the UI's own.
 */
import type * as t from "./types.ts";

export const OPERATIONS = {
  session: { method: "get", path: "/api/v1/session" },
  signInMethods: { method: "get", path: "/auth/methods" },
  signInWithToken: { method: "post", path: "/auth/token" },
  signOut: { method: "post", path: "/auth/sign-out" },

  status: { method: "get", path: "/api/v1/status" },
  connections: { method: "get", path: "/api/v1/connections" },
  repositories: { method: "get", path: "/api/v1/repositories" },
  repository: { method: "get", path: "/api/v1/repositories/{id}" },
  repositoryResults: { method: "get", path: "/api/v1/repositories/{id}/results" },
  repositoryPolicies: { method: "get", path: "/api/v1/repositories/{id}/policies" },
  repositoryTrend: { method: "get", path: "/api/v1/repositories/{id}/trend" },
  repositoryBadge: { method: "get", path: "/api/v1/repositories/{id}/badge" },
  rescan: { method: "post", path: "/api/v1/repositories/{id}/rescan" },
  fixability: { method: "get", path: "/api/v1/repositories/{id}/recipes/{recipeId}/fix" },
  proposeFix: { method: "post", path: "/api/v1/repositories/{id}/recipes/{recipeId}/fix" },
  fixes: { method: "get", path: "/api/v1/fixes" },
  fixDiff: { method: "get", path: "/api/v1/fixes/{id}/diff" },
  remediation: { method: "get", path: "/api/v1/remediation" },
  pauseRemediation: { method: "post", path: "/api/v1/remediation/pause" },
  resumeRemediation: { method: "post", path: "/api/v1/remediation/resume" },
  resumeRecipe: { method: "post", path: "/api/v1/remediation/recipes/{id}/resume" },
  recipeFixes: { method: "get", path: "/api/v1/recipes/{id}/fixes" },
  campaigns: { method: "get", path: "/api/v1/campaigns" },
  campaign: { method: "get", path: "/api/v1/campaigns/{id}" },
  campaignCoverage: { method: "post", path: "/api/v1/campaigns/coverage" },
  startCampaign: { method: "post", path: "/api/v1/campaigns" },
  pauseCampaign: { method: "post", path: "/api/v1/campaigns/{id}/pause" },
  resumeCampaign: { method: "post", path: "/api/v1/campaigns/{id}/resume" },
  cancelCampaign: { method: "post", path: "/api/v1/campaigns/{id}/cancel" },
  recipes: { method: "get", path: "/api/v1/recipes" },
  recipe: { method: "get", path: "/api/v1/recipes/{id}" },
  recipeResults: { method: "get", path: "/api/v1/recipes/{id}/results" },
  recipeTrend: { method: "get", path: "/api/v1/recipes/{id}/trend" },
  runRecipe: { method: "post", path: "/api/v1/recipes/{id}/run" },
  evaluations: { method: "get", path: "/api/v1/evaluations" },
  findings: { method: "get", path: "/api/v1/findings" },
  findingsSummary: { method: "get", path: "/api/v1/findings/summary" },
  exemptions: { method: "get", path: "/api/v1/exemptions" },
  rollups: { method: "get", path: "/api/v1/rollups" },
  rollupTrend: { method: "get", path: "/api/v1/rollups/{dimension}/trend" },
  movers: { method: "get", path: "/api/v1/movers" },
  annotations: { method: "get", path: "/api/v1/annotations" },
  runs: { method: "get", path: "/api/v1/runs" },
  run: { method: "get", path: "/api/v1/runs/{id}" },
  startRun: { method: "post", path: "/api/v1/runs" },
  tokens: { method: "get", path: "/api/v1/tokens" },
  createToken: { method: "post", path: "/api/v1/tokens" },
  revokeToken: { method: "post", path: "/api/v1/tokens/{id}/revoke" },
} as const;

export type Operation = keyof typeof OPERATIONS;

/** What each operation answers with. */
export interface Answers {
  session: t.SessionInfo;
  signInMethods: { methods: t.SignInMethod[] };
  signInWithToken: undefined;
  signOut: undefined;
  status: t.InstallationStatus;
  connections: t.Page<t.Connection>;
  repositories: t.Page<t.Repository>;
  repository: t.RepositoryDetail;
  repositoryResults: t.Page<t.Result>;
  repositoryPolicies: t.RepositoryPolicies;
  repositoryTrend: t.Page<t.RepositoryDay>;
  repositoryBadge: { enabled: boolean; path: string | null };
  rescan: t.Run;
  fixability: t.Fixability;
  proposeFix: t.Fix;
  fixes: t.Page<t.Fix>;
  fixDiff: t.FixDiff;
  remediation: t.RemediationStatus;
  pauseRemediation: { paused: boolean; changed: boolean };
  resumeRemediation: { paused: boolean; changed: boolean };
  resumeRecipe: { recipeId: string; changed: boolean };
  recipeFixes: t.RecipeFixes;
  campaigns: t.Page<t.Campaign>;
  campaign: t.CampaignDetail;
  campaignCoverage: t.Coverage;
  startCampaign: t.CampaignDetail;
  pauseCampaign: t.CampaignDetail;
  resumeCampaign: t.CampaignDetail;
  cancelCampaign: t.CampaignDetail;
  recipes: t.Page<t.Recipe>;
  recipe: t.RecipeDetail;
  recipeResults: t.Page<t.Result>;
  recipeTrend: t.Page<t.RecipeDay>;
  runRecipe: t.Run;
  evaluations: t.Page<t.Evaluation>;
  findings: t.Page<t.Finding>;
  findingsSummary: t.FindingSummary;
  exemptions: t.Page<t.Exemption>;
  rollups: t.Page<t.Rollup>;
  rollupTrend: t.Page<t.Rollup>;
  movers: t.Movers;
  annotations: t.Page<t.Annotation>;
  runs: t.Page<t.Run>;
  run: t.Run;
  startRun: t.Run;
  tokens: t.Page<t.ApiToken>;
  createToken: t.CreatedApiToken;
  revokeToken: t.ApiToken;
}

export type QueryValue = string | number | boolean | undefined | null | ReadonlyArray<string | number>;
export type Query = Record<string, QueryValue>;

export interface CallOptions {
  /** Values for the `{name}` parts of the operation's path. */
  params?: Record<string, string | number>;
  query?: Query;
  body?: unknown;
}

/** A request the server answered with an error, or could not be made at all (`status` 0). */
export class ApiError extends Error {
  override readonly name = "ApiError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The address of an operation: its path with the parameters filled in, and the query that is not empty. */
export function urlOf(operation: Operation, options: CallOptions = {}): string {
  const path = OPERATIONS[operation].path.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = options.params?.[name];
    if (value === undefined) throw new Error(`${operation} needs "${name}"`);
    return encodeURIComponent(String(value));
  });
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(options.query ?? {})) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) for (const item of value) search.append(name, String(item));
    else search.set(name, String(value));
  }
  const query = search.toString();
  return query === "" ? path : `${path}?${query}`;
}

export interface Client {
  call<O extends Operation>(operation: O, options?: CallOptions): Promise<Answers[O]>;
}

export interface ClientOptions {
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Called when the server says the caller is not signed in (any more). */
  onUnauthorized?: () => void;
}

export function createClient(options: ClientOptions = {}): Client {
  const send = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  return {
    async call(operation, call = {}) {
      const { method } = OPERATIONS[operation];
      let response: Response;
      try {
        response = await send(urlOf(operation, call), {
          method: method.toUpperCase(),
          headers: { accept: "application/json", ...(call.body === undefined ? {} : { "content-type": "application/json" }) },
          ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
          credentials: "same-origin",
        });
      } catch {
        throw new ApiError(0, "unreachable", "The server could not be reached. Check your connection and try again.");
      }
      if (response.status === 204) return undefined as never;
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      if (!response.ok) {
        const error = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
        // Signing in with a wrong token is a 401 of its own; it does not mean the session ended.
        if (response.status === 401 && operation !== "signInWithToken") options.onUnauthorized?.();
        throw new ApiError(
          response.status,
          typeof error?.code === "string" ? error.code : "error",
          typeof error?.message === "string" ? error.message : `The server answered ${response.status}.`,
        );
      }
      return body as never;
    },
  };
}
