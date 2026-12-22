import { ProviderError, RateLimitedError, type RepositoryToken, withoutTrailingSlashes } from "@lanterna-rubra/core";
import type { Db } from "@lanterna-rubra/store";

import type { ProviderKit, TokenBroker, TokenRequest } from "../deps.ts";
import { activeTraceparent } from "../telemetry/index.ts";

export class BrokerRefusedError extends Error {
  override readonly name = "BrokerRefusedError";
}

/**
 * The scheduler that hands out tokens did not answer, for as long as the broker was willing to
 * wait. Nothing is wrong with the job: it is put back without having spent an attempt.
 */
export class BrokerUnreachableError extends Error {
  override readonly name = "BrokerUnreachableError";
}

/**
 * A budget of provider rate-limit points per minute, per connection, spent as tokens are issued.
 *
 * Every download of a repository begins with a token from the broker, so pacing the broker paces
 * every worker, however many there are. The budget is a token bucket: it refills evenly, and
 * holds at most a quarter of a minute's worth, so that no 60 seconds see more than 1.25 times
 * the budget. GitHub's secondary limit is 900 points a minute; the default budget of 700 stays
 * under it.
 */
export const DEFAULT_POINTS_PER_MINUTE = 700;

export class Pacer {
  private readonly buckets = new Map<string, { points: number; at: number }>();

  constructor(
    /** The budget of a connection whose `pacePerMinute` the control repo does not give, and whose provider has none of its own. 0 turns pacing off. */
    readonly pointsPerMinute: number = DEFAULT_POINTS_PER_MINUTE,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Spend `points` for a connection. When the budget does not allow it yet, returns when it will.
   * `perMinute` is the connection's own budget, where its provider counts in another unit than
   * the installation's default.
   */
  take(connectionId: string, points: number, perMinute: number = this.pointsPerMinute): Date | undefined {
    if (perMinute <= 0) return undefined;
    const capacity = Math.max(points, perMinute / 4);
    const perMs = perMinute / 60_000;
    const at = this.now();
    const bucket = this.buckets.get(connectionId) ?? { points: capacity, at };
    bucket.points = Math.min(capacity, bucket.points + (at - bucket.at) * perMs);
    bucket.at = at;
    this.buckets.set(connectionId, bucket);
    if (bucket.points < points) return new Date(at + Math.ceil((points - bucket.points) / perMs));
    bucket.points -= points;
    return undefined;
  }
}

/**
 * The "resource" of a refusal that comes from the server's own pacing (`pacePerMinute` of a connection)
 * rather than from the provider: nothing went wrong, the job is simply early.
 */
export const PACED = "requests per minute";

/**
 * Issue the read token for the repository of a job — after checking, in the database, that the
 * job exists, is in progress and is held by the worker that asks. The worker never names a
 * repository: it gets the token for its job's repository and for no other.
 */
export async function issueToken(db: Db, kit: ProviderKit, job: TokenRequest, pacer?: Pacer): Promise<RepositoryToken> {
  const row =
    job.kind === "fix"
      ? // A fix being generated is held the way a job is; what it gets is the same token that only reads.
        await db
          .selectFrom("fix_attempt")
          .innerJoin("repository", "repository.id", "fix_attempt.repository_id")
          .innerJoin("connection", "connection.id", "fix_attempt.connection_id")
          .select([
            "repository.full_name",
            "connection.id",
            "connection.provider",
            "connection.organization",
            "connection.project",
            "connection.api_url",
            "connection.pace_per_minute",
          ])
          .where("fix_attempt.id", "=", job.id)
          .where("fix_attempt.worker_id", "=", job.workerId)
          .where("fix_attempt.state", "=", "generating")
          .where("fix_attempt.leased_until", ">", new Date())
          .executeTakeFirst()
      : await db
          .selectFrom("job")
          .innerJoin("repository", "repository.id", "job.repository_id")
          .innerJoin("connection", "connection.id", "job.connection_id")
          .select([
            "repository.full_name",
            "connection.id",
            "connection.provider",
            "connection.organization",
            "connection.project",
            "connection.api_url",
            "connection.pace_per_minute",
          ])
          .where("job.id", "=", job.id)
          .where("job.worker_id", "=", job.workerId)
          .where("job.status", "=", "active")
          .where("job.leased_until", ">", new Date())
          .executeTakeFirst();
  if (!row) throw new BrokerRefusedError(`${job.kind === "fix" ? "Fix" : "Job"} ${job.id} is not held by worker ${job.workerId}`);
  const connection = { id: row.id, provider: row.provider, organization: row.organization, project: row.project, apiUrl: row.api_url };
  // The worker puts the job aside until then, and holds the connection's other jobs back too.
  // The pace is the connection's own where the control repo gives it one, then its provider's, then the pacer's.
  const wait = pacer?.take(row.id, kit.contentCost?.(connection) ?? 1, row.pace_per_minute ?? kit.contentBudget?.(connection));
  if (wait !== undefined) throw new RateLimitedError(PACED, wait);
  return kit.provider(connection).mintToken(row.full_name);
}

/** The broker of a process that holds the provider credentials itself (role `all`). */
export function localBroker(db: Db, kit: ProviderKit, pacer?: Pacer): TokenBroker {
  return { tokenFor: (job) => issueToken(db, kit, job, pacer) };
}

export interface HttpBrokerOptions {
  /** How long one request for a token waits for a scheduler that does not answer. Default: two minutes. */
  waitMs?: number;
  /** How long a single attempt may take. Default: 30 seconds. */
  attemptTimeoutMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

const abortableSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * The broker of a worker: it asks a scheduler over the internal endpoint.
 *
 * A scheduler is restarted, upgraded and replaced like any other process, and a run must not
 * pay for that. While no scheduler answers — the connection fails, or whatever stands in front
 * of it says there is none — the broker keeps asking, a little more slowly each time, and the
 * job in the worker's hands simply takes longer. Only after `waitMs` does it give up, with a
 * `BrokerUnreachableError`, which costs the job nothing either.
 */
export function httpBroker(
  baseUrl: string,
  internalToken: string,
  fetchImpl: typeof fetch = fetch,
  options: HttpBrokerOptions = {},
): TokenBroker {
  const url = `${withoutTrailingSlashes(baseUrl)}/internal/v1/token`;
  const waitMs = options.waitMs ?? 120_000;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 30_000;
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  return {
    async tokenFor(job) {
      const startedAt = now();
      let response: Response | undefined;
      for (let attempt = 0; ; attempt++) {
        let reason: string;
        try {
          const timeout = AbortSignal.timeout(attemptTimeoutMs);
          // The span this is asked from, where there is one: what the scheduler does for it belongs to the same trace.
          const traceparent = activeTraceparent();
          response = await fetchImpl(url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${internalToken}`,
              "content-type": "application/json",
              ...(traceparent === undefined ? {} : { traceparent }),
            },
            body: JSON.stringify({ jobId: job.id, workerId: job.workerId, ...(job.kind === "fix" ? { kind: "fix" } : {}) }),
            signal: job.signal ? AbortSignal.any([timeout, job.signal]) : timeout,
          });
          // What a proxy or a load balancer answers when no scheduler stands behind it.
          if (response.status !== 502 && response.status !== 503 && response.status !== 504) break;
          reason = `HTTP ${response.status}`;
          await response.body?.cancel().catch(() => {});
          response = undefined;
        } catch (error) {
          reason = (error as Error).message;
        }
        const waited = now() - startedAt;
        if (job.signal?.aborted || waited >= waitMs)
          throw new BrokerUnreachableError(
            `The scheduler at ${baseUrl} did not answer a request for a token${job.signal?.aborted ? "" : ` for ${Math.round(waited / 1000)} s`}: ${reason}`,
          );
        await sleep(Math.min(8_000, 500 * 2 ** attempt, Math.max(1, waitMs - waited)), job.signal);
      }
      const body = (await response.json().catch(() => ({}))) as {
        token?: string;
        expiresAt?: string;
        error?: { code?: string; message?: string; resetAt?: string; resource?: string };
      };
      if (response.ok && typeof body.token === "string") {
        return body.expiresAt === undefined ? { token: body.token } : { token: body.token, expiresAt: body.expiresAt };
      }
      const message = body.error?.message ?? `HTTP ${response.status}`;
      if (response.status === 403) throw new BrokerRefusedError(message);
      if (response.status === 429 && body.error?.resetAt !== undefined)
        throw new RateLimitedError(body.error.resource ?? "core", new Date(body.error.resetAt));
      throw new ProviderError(`The token broker refused: ${message}`, response.status, response.status >= 500 || response.status === 429);
    },
  };
}
