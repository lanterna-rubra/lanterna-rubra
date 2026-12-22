import {
  type ObservedRequest,
  ProviderError,
  type RateLimit,
  RateLimitedError,
  untrustedCertificate,
  withoutTrailingSlashes,
} from "@lanterna-rubra/core";

/** The version of the REST API every request names, unless it names a preview of its own. */
export const API_VERSION = "7.1";
const DEFAULT_BASE_URL = "https://dev.azure.com";
/** Never wait longer than this for a limit to reset in one go; a reset further away is somebody's mistake. */
const MAX_WAIT_MS = 10 * 60_000;
/** The service counts in its own units over a sliding window, and names none: this is what its limits are reported under. */
export const RATE_RESOURCE = "tstu";

/**
 * What a request is authorized with. A personal access token never changes; a service
 * principal's token runs out and is renewed, and this is asked before every request.
 */
export interface AzureDevOpsCredential {
  /** The token to send now. */
  token(): Promise<string> | string;
  /** When that token runs out, as an ISO timestamp. Absent for one that does not run out by itself. */
  expiresAt?(): string | undefined;
}

/** A personal access token, as a credential. */
export const personalAccessToken = (token: string): AzureDevOpsCredential => ({ token: () => token });

/**
 * The `Authorization` header for a token. A token of Microsoft Entra ID is a JSON Web Token —
 * three parts with dots between — and goes as a bearer; a personal access token has no dot and
 * goes as the password of basic authentication, with no user.
 */
export function authorizationFor(token: string): string {
  if (token.split(".").length === 3) return `Bearer ${token}`;
  return `Basic ${Buffer.from(`:${token}`).toString("base64")}`;
}

export interface AzureDevOpsClientOptions {
  /** The organization: the first part of every address. */
  organization: string;
  /** Where the service is, without the organization. `https://dev.azure.com` unless a test says otherwise. */
  baseUrl?: string;
  credential: AzureDevOpsCredential;
  fetch?: typeof fetch;
  /** Called with every limit the service reports, so that a budget can be shared between processes. */
  onRateLimit?(limit: RateLimit): void;
  /** Called once for every request sent, with what came of it: for whoever counts and times them. */
  onRequest?(request: ObservedRequest): void;
  /** Called when the client holds back because the service said to. */
  onWait?(wait: { resource: string; ms: number }): void;
  /**
   * What to do when the service says to hold back: wait here (`"wait"`, the default), or raise
   * `RateLimitedError` so that the caller can put the work aside (`"throw"`).
   */
  whenLimited?: "wait" | "throw";
  maxRetries?: number;
  sleep?(ms: number): Promise<void>;
  userAgent?: string;
}

export interface AzureDevOpsResponse {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  json<T>(): Promise<T>;
  text(): Promise<string>;
}

export interface RequestInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** A token in place of the client's own credential. */
  token?: string;
  /** Statuses at or above 400 that the caller is prepared for: returned, not raised. */
  expect?: number[];
  /** Fewer retries than the client's own. */
  maxRetries?: number;
  /** The API version, where a request needs a preview. */
  version?: string;
}

/**
 * A thin client for the REST API of Azure DevOps Services: authorization, the API version,
 * retries with backoff, the service's limits, and request accounting. It knows the organization
 * and nothing about repositories.
 */
export class AzureDevOpsClient {
  /** `https://dev.azure.com/<organization>`. */
  readonly url: string;
  readonly requests: Record<string, number> = {};
  private readonly limits = new Map<string, RateLimit>();
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  /** The service asked for no request before this moment (`Retry-After` on an answer that was not a refusal). */
  private notBefore = 0;

  constructor(private readonly options: AzureDevOpsClientOptions) {
    this.url = `${withoutTrailingSlashes(options.baseUrl ?? DEFAULT_BASE_URL)}/${encodeURIComponent(options.organization)}`;
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? Bun.sleep;
  }

  rateLimits(): RateLimit[] {
    return [...this.limits.values()].sort((a, b) => a.resource.localeCompare(b.resource));
  }

  /** Tell the client about a limit it did not observe itself (another process did). */
  noteRateLimit(limit: RateLimit): void {
    this.limits.set(limit.resource, limit);
  }

  private count(kind: string): void {
    this.requests[kind] = (this.requests[kind] ?? 0) + 1;
  }

  /**
   * The service says how much is left only once a good part of it is used: `X-RateLimit-Remaining`
   * with the limit and the moment it is whole again, in seconds since the epoch.
   */
  private observeHeaders(headers: Headers): void {
    const remaining = Number(headers.get("x-ratelimit-remaining"));
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (!headers.has("x-ratelimit-remaining") || !Number.isFinite(remaining) || !Number.isFinite(reset)) return;
    const limit: RateLimit = {
      resource: RATE_RESOURCE,
      limit: Number(headers.get("x-ratelimit-limit")) || 0,
      remaining,
      resetAt: new Date(reset * 1000).toISOString(),
    };
    this.limits.set(limit.resource, limit);
    this.options.onRateLimit?.(limit);
  }

  private async limited(resetAt: Date): Promise<void> {
    if (this.options.whenLimited === "throw") throw new RateLimitedError(RATE_RESOURCE, resetAt);
    const wait = resetAt.getTime() - Date.now();
    if (wait > MAX_WAIT_MS) throw new RateLimitedError(RATE_RESOURCE, resetAt);
    if (wait > 0) {
      this.options.onWait?.({ resource: RATE_RESOURCE, ms: wait });
      await this.sleep(wait);
    }
  }

  /** Hold back, or refuse, while the service has said to. */
  private async respectBudget(): Promise<void> {
    if (this.notBefore > Date.now()) {
      const until = new Date(this.notBefore);
      this.notBefore = 0;
      await this.limited(until);
    }
    const limit = this.limits.get(RATE_RESOURCE);
    if (!limit) return;
    const resetAt = new Date(limit.resetAt);
    if (limit.remaining > 0 || resetAt.getTime() <= Date.now()) return;
    await this.limited(resetAt);
    // After the reset the old numbers say nothing; the next answer brings new ones, or none.
    this.limits.delete(RATE_RESOURCE);
  }

  /** The address of a path under the organization, with the API version it is asked in. */
  address(path: string, version: string = API_VERSION): string {
    const url = path.startsWith("http") ? path : `${this.url}${path}`;
    return /[?&]api-version=/.test(url) ? url : `${url}${url.includes("?") ? "&" : "?"}api-version=${version}`;
  }

  /**
   * Send one request. A failure that may pass is retried with exponential backoff; an answer
   * that says "slow down" is obeyed. Any other status at or above 400 is raised unless `expect`
   * lists it.
   */
  async request(kind: string, path: string, init: RequestInit = {}): Promise<AzureDevOpsResponse> {
    const url = this.address(path, init.version);
    const maxRetries = Math.min(init.maxRetries ?? Infinity, this.options.maxRetries ?? 4);
    const method = init.method ?? "GET";

    for (let attempt = 0; ; attempt++) {
      await this.respectBudget();
      const token = init.token ?? (await this.options.credential.token());
      let response: Response;
      this.count(kind);
      const startedAt = Date.now();
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: {
            accept: "application/json",
            "user-agent": this.options.userAgent ?? "lanterna-rubra",
            authorization: authorizationFor(token),
            // Without this the service answers a request it does not authorize with a sign-in page and a 203.
            "x-tfs-fedauthredirect": "Suppress",
            ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            ...init.headers,
          },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        });
      } catch (error) {
        this.options.onRequest?.({
          kind,
          method,
          resource: RATE_RESOURCE,
          startedAt,
          durationMs: Date.now() - startedAt,
          error: (error as Error).message,
        });
        // Asking again does not make a certificate trusted.
        const untrusted = untrustedCertificate(error, url);
        if (untrusted !== undefined) throw new ProviderError(`${kind}: ${untrusted}`);
        if (attempt >= maxRetries) throw new ProviderError(`${kind}: the request failed: ${(error as Error).message}`, undefined, true);
        await this.sleep(backoff(attempt));
        continue;
      }
      this.observeHeaders(response.headers);
      if (this.options.onRequest) {
        const remaining = Number(response.headers.get("x-ratelimit-remaining"));
        this.options.onRequest({
          kind,
          method,
          resource: RATE_RESOURCE,
          startedAt,
          durationMs: Date.now() - startedAt,
          status: response.status,
          ...(response.headers.has("x-ratelimit-remaining") && Number.isFinite(remaining) ? { remaining } : {}),
        });
      }

      const retryAfter = Number(response.headers.get("retry-after"));
      const told = response.headers.has("retry-after") && Number.isFinite(retryAfter) && retryAfter > 0;
      // Refused for now: 429, or a 503 that says when to come back.
      if (response.status === 429 || (response.status === 503 && told)) {
        await response.body?.cancel();
        const resetHeader = Number(response.headers.get("x-ratelimit-reset"));
        const resetAt = told
          ? new Date(Date.now() + retryAfter * 1000)
          : new Date(Number.isFinite(resetHeader) && resetHeader * 1000 > Date.now() ? resetHeader * 1000 : Date.now() + 30_000);
        if (attempt >= maxRetries) throw new RateLimitedError(RATE_RESOURCE, resetAt);
        await this.limited(resetAt);
        continue;
      }
      // Answered, and asked to leave a pause before the next one.
      if (told) this.notBefore = Date.now() + Math.min(retryAfter * 1000, MAX_WAIT_MS);
      if (response.status >= 500 && attempt < maxRetries) {
        await response.body?.cancel();
        await this.sleep(backoff(attempt));
        continue;
      }
      // A sign-in page in place of an answer: the token is not one the service knows, or has run out.
      const refused = response.status === 203 || response.status === 302 ? 401 : response.status;
      if (refused >= 400 && !(init.expect ?? []).includes(refused)) {
        const text = response.status === refused ? await response.text().catch(() => "") : "";
        if (response.status !== refused) await response.body?.cancel();
        throw new ProviderError(`${kind}: ${refused} ${messageOf(text, refused)}`.trim(), refused, refused >= 500);
      }
      return {
        status: refused,
        headers: response.headers,
        body: response.body,
        json: <T>() => response.json() as Promise<T>,
        text: () => response.text(),
      };
    }
  }

  /** One answer as JSON. */
  async get<T>(kind: string, path: string, init: RequestInit = {}): Promise<T> {
    return (await this.request(kind, path, init)).json<T>();
  }

  /**
   * Every item of a list, in the pieces the service gives it in: a list that goes on says so
   * with a continuation token in a header, and the next piece is asked for with it.
   */
  async *list<T>(kind: string, path: string, init: RequestInit = {}): AsyncGenerator<T[], void> {
    let continuation: string | undefined;
    for (;;) {
      const next: string =
        continuation === undefined ? path : `${path}${path.includes("?") ? "&" : "?"}continuationToken=${encodeURIComponent(continuation)}`;
      const response = await this.request(kind, next, init);
      if (response.status >= 400) return;
      const payload = await response.json<{ value?: T[] }>();
      yield payload.value ?? [];
      const token = response.headers.get("x-ms-continuationtoken");
      if (token === null || token === "" || token === continuation) return;
      continuation = token;
    }
  }

  /** Every item of a list that is asked for by `$top` and `$skip`. */
  async *paged<T>(kind: string, path: string, size = 100): AsyncGenerator<T[], void> {
    for (let skip = 0; ; skip += size) {
      const payload = await this.get<{ value?: T[] }>(kind, `${path}${path.includes("?") ? "&" : "?"}$top=${size}&$skip=${skip}`);
      const items = payload.value ?? [];
      if (items.length > 0) yield items;
      if (items.length < size) return;
    }
  }
}

/** What the service said went wrong, from an answer that may or may not be JSON. */
function messageOf(text: string, status: number): string {
  if (status === 401) return "the token was not accepted";
  try {
    const parsed = JSON.parse(text) as { message?: string };
    if (typeof parsed.message === "string") return parsed.message.slice(0, 300);
  } catch {
    // Not JSON: a page, or nothing.
  }
  return text.trimStart().startsWith("<") ? "" : text.slice(0, 300);
}

function backoff(attempt: number): number {
  return Math.min(30_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
}
