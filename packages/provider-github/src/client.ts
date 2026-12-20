import { ProviderError, type RateLimit, RateLimitedError, withoutTrailingSlashes } from "@lanterna-rubra/core";

export interface GitHubClientOptions {
  /** API base URL, without a trailing slash. `https://api.github.com`, or `https://host/api/v3` on Enterprise Server. */
  apiUrl?: string;
  /** Supplies the `Authorization` token for each request. */
  token(): Promise<string> | string;
  fetch?: typeof fetch;
  /** Called with every rate limit the API reports, so that a budget can be shared between processes. */
  onRateLimit?(limit: RateLimit): void;
  /** Called once for every request sent, with what came of it: for whoever counts and times them. */
  onRequest?(request: ObservedRequest): void;
  /** Called when the client holds back until a limit of the provider resets. */
  onWait?(wait: { resource: string; ms: number }): void;
  /**
   * What to do when a limit is exhausted: wait here until it resets (`"wait"`, the default), or
   * raise `RateLimitedError` so that the caller can put the work aside (`"throw"`).
   */
  whenLimited?: "wait" | "throw";
  /** Requests are not sent while fewer than this many remain. */
  reserve?: number;
  maxRetries?: number;
  sleep?(ms: number): Promise<void>;
  userAgent?: string;
}

/** One request as it was sent: what kind, when, how long, and what answered. Never its address, its body or its token. */
export interface ObservedRequest {
  kind: string;
  method: string;
  resource: string;
  /** Milliseconds since the epoch. */
  startedAt: number;
  durationMs: number;
  /** Absent when no answer came. */
  status?: number;
  /** What is left of the budget the answer reported, if it reported one. */
  remaining?: number;
  error?: string;
}

export interface GitHubResponse {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  json<T>(): Promise<T>;
  text(): Promise<string>;
}

const DEFAULT_API_URL = "https://api.github.com";
const API_VERSION = "2022-11-28";
/** Never wait longer than this for a limit to reset in one go; a reset further away is somebody's mistake. */
const MAX_WAIT_MS = 65 * 60_000;

/**
 * A thin client for the GitHub API: authentication, retries with backoff, rate limits and request
 * accounting. It knows nothing about repositories.
 */
export class GitHubClient {
  readonly apiUrl: string;
  readonly requests: Record<string, number> = {};
  private readonly limits = new Map<string, RateLimit>();
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: GitHubClientOptions) {
    this.apiUrl = withoutTrailingSlashes(options.apiUrl ?? DEFAULT_API_URL);
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? Bun.sleep;
  }

  get graphqlUrl(): string {
    // Enterprise Server serves REST under /api/v3 and GraphQL under /api/graphql.
    return this.apiUrl.endsWith("/api/v3") ? `${this.apiUrl.slice(0, -3)}/graphql` : `${this.apiUrl}/graphql`;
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

  private observe(limit: RateLimit): void {
    this.limits.set(limit.resource, limit);
    this.options.onRateLimit?.(limit);
  }

  private observeHeaders(headers: Headers): void {
    const remaining = Number(headers.get("x-ratelimit-remaining"));
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (!headers.has("x-ratelimit-remaining") || !Number.isFinite(remaining) || !Number.isFinite(reset)) return;
    this.observe({
      resource: headers.get("x-ratelimit-resource") ?? "core",
      limit: Number(headers.get("x-ratelimit-limit")) || 0,
      remaining,
      resetAt: new Date(reset * 1000).toISOString(),
    });
  }

  /** Hold back, or refuse, when the budget of a resource is known to be used up. */
  private async respectBudget(resource: string): Promise<void> {
    const limit = this.limits.get(resource);
    if (!limit) return;
    // A request's cost is not known before it is sent (a GraphQL page costs several points),
    // so the reserve is never smaller than a handful.
    const reserve = this.options.reserve ?? Math.max(10, Math.min(100, Math.floor(limit.limit * 0.02)));
    const resetAt = new Date(limit.resetAt);
    if (limit.remaining > reserve || resetAt.getTime() <= Date.now()) return;
    await this.limited(resource, resetAt);
    // After the reset the old numbers say nothing; the next response brings new ones.
    this.limits.delete(resource);
  }

  private async limited(resource: string, resetAt: Date): Promise<void> {
    if (this.options.whenLimited === "throw") throw new RateLimitedError(resource, resetAt);
    const wait = resetAt.getTime() - Date.now() + 1_000;
    if (wait > MAX_WAIT_MS) throw new RateLimitedError(resource, resetAt);
    if (wait > 0) {
      this.options.onWait?.({ resource, ms: wait });
      await this.sleep(wait);
    }
  }

  /**
   * Send one request. Transient failures are retried with exponential backoff; a response that
   * says "slow down" is obeyed. Any other status at or above 400 is returned to the caller
   * unless `expect` lists the statuses it is prepared for.
   */
  async request(
    kind: string,
    path: string,
    init: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      token?: string;
      resource?: string;
      expect?: number[];
      redirect?: "follow" | "manual" | "error";
      /** Fewer retries than the client's own, for a caller that has something better to do than repeat itself. */
      maxRetries?: number;
    } = {},
  ): Promise<GitHubResponse> {
    const url = path.startsWith("http") ? path : `${this.apiUrl}${path}`;
    const resource = init.resource ?? "core";
    const maxRetries = Math.min(init.maxRetries ?? Infinity, this.options.maxRetries ?? 4);

    for (let attempt = 0; ; attempt++) {
      await this.respectBudget(resource);
      const token = init.token ?? (await this.options.token());
      let response: Response;
      this.count(kind);
      const startedAt = Date.now();
      const method = init.method ?? "GET";
      try {
        response = await this.fetchImpl(url, {
          method: init.method ?? "GET",
          redirect: init.redirect ?? "follow",
          headers: {
            accept: "application/vnd.github+json",
            "x-github-api-version": API_VERSION,
            "user-agent": this.options.userAgent ?? "lanterna-rubra",
            authorization: `Bearer ${token}`,
            ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            ...init.headers,
          },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        });
      } catch (error) {
        this.options.onRequest?.({
          kind,
          method,
          resource,
          startedAt,
          durationMs: Date.now() - startedAt,
          error: (error as Error).message,
        });
        if (attempt >= maxRetries)
          throw new ProviderError(`${kind}: request to ${url} failed: ${(error as Error).message}`, undefined, true);
        await this.sleep(backoff(attempt));
        continue;
      }
      this.observeHeaders(response.headers);
      if (this.options.onRequest) {
        const remaining = Number(response.headers.get("x-ratelimit-remaining"));
        this.options.onRequest({
          kind,
          method,
          resource,
          startedAt,
          durationMs: Date.now() - startedAt,
          status: response.status,
          ...(response.headers.has("x-ratelimit-remaining") && Number.isFinite(remaining) ? { remaining } : {}),
        });
      }

      const retryAfter = Number(response.headers.get("retry-after"));
      const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
      if ((response.status === 403 || response.status === 429) && (exhausted || response.headers.has("retry-after"))) {
        await response.body?.cancel();
        const resetHeader = Number(response.headers.get("x-ratelimit-reset"));
        const resetAt =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? new Date(Date.now() + retryAfter * 1000)
            : new Date(Number.isFinite(resetHeader) && resetHeader > 0 ? resetHeader * 1000 : Date.now() + 60_000);
        if (attempt >= maxRetries) throw new RateLimitedError(resource, resetAt);
        await this.limited(response.headers.get("x-ratelimit-resource") ?? resource, resetAt);
        continue;
      }
      if (response.status >= 500 && attempt < maxRetries) {
        await response.body?.cancel();
        await this.sleep(backoff(attempt));
        continue;
      }
      if (response.status >= 400 && !(init.expect ?? []).includes(response.status)) {
        const text = await response.text().catch(() => "");
        let message = text.slice(0, 300);
        try {
          message = (JSON.parse(text) as { message?: string }).message ?? message;
        } catch {
          // Not JSON; the text itself is the message.
        }
        throw new ProviderError(`${kind}: ${response.status} ${message}`.trim(), response.status, response.status >= 500);
      }
      return {
        status: response.status,
        headers: response.headers,
        body: response.body,
        json: <T>() => response.json() as Promise<T>,
        text: () => response.text(),
      };
    }
  }

  /** One GraphQL query. The point cost and remaining budget are read from the `rateLimit` field when the query asks for it. */
  async graphql<T>(kind: string, query: string, variables: Record<string, unknown>, options: { maxRetries?: number } = {}): Promise<T> {
    const response = await this.request(kind, this.graphqlUrl, {
      method: "POST",
      body: { query, variables },
      resource: "graphql",
      ...options,
    });
    const payload = await response.json<{
      data?: T & { rateLimit?: { limit: number; remaining: number; resetAt: string } };
      errors?: Array<{ message: string; type?: string }>;
    }>();
    const rate = payload.data?.rateLimit;
    if (rate) this.observe({ resource: "graphql", limit: rate.limit, remaining: rate.remaining, resetAt: rate.resetAt });
    if (payload.errors?.length) {
      const limited = payload.errors.find((error) => error.type === "RATE_LIMITED");
      if (limited) throw new RateLimitedError("graphql", new Date(this.limits.get("graphql")?.resetAt ?? Date.now() + 60_000));
      // A field that could not be resolved for one node comes with partial data; the rest is still good.
      if (!payload.data) throw new ProviderError(`${kind}: ${payload.errors.map((error) => error.message).join("; ")}`);
    }
    if (!payload.data) throw new ProviderError(`${kind}: the response carried no data`);
    return payload.data;
  }

  /** Every item of a paginated REST list, following `Link: rel="next"`. */
  async *paginate<T>(kind: string, path: string, init: { expect?: number[]; token?: string } = {}): AsyncGenerator<T[], void> {
    let next: string | undefined = path;
    while (next !== undefined) {
      const response = await this.request(kind, next, init);
      if (response.status >= 400) return;
      yield await response.json<T[]>();
      next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
    }
  }
}

function backoff(attempt: number): number {
  return Math.min(30_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
}
