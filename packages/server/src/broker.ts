import { ProviderError, RateLimitedError, type RepositoryToken } from "@lanterna-rubra/core";
import type { Db } from "@lanterna-rubra/store";

import type { ProviderKit, TokenBroker, TokenRequest } from "./deps.ts";

export class BrokerRefusedError extends Error {
  override readonly name = "BrokerRefusedError";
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
export class Pacer {
  private readonly buckets = new Map<string, { points: number; at: number }>();

  constructor(
    /** 0 turns pacing off. */
    readonly pointsPerMinute: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Spend `points` for a connection. When the budget does not allow it yet, returns when it will. */
  take(connectionId: string, points: number): Date | undefined {
    if (this.pointsPerMinute <= 0) return undefined;
    const capacity = Math.max(points, this.pointsPerMinute / 4);
    const perMs = this.pointsPerMinute / 60_000;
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
 * The "resource" of a refusal that comes from the server's own pacing (`LR_PROVIDER_POINTS_PER_MINUTE`)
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
          .select(["repository.full_name", "connection.id", "connection.provider", "connection.organization", "connection.api_url"])
          .where("fix_attempt.id", "=", job.id)
          .where("fix_attempt.worker_id", "=", job.workerId)
          .where("fix_attempt.state", "=", "generating")
          .where("fix_attempt.leased_until", ">", new Date())
          .executeTakeFirst()
      : await db
          .selectFrom("job")
          .innerJoin("repository", "repository.id", "job.repository_id")
          .innerJoin("connection", "connection.id", "job.connection_id")
          .select(["repository.full_name", "connection.id", "connection.provider", "connection.organization", "connection.api_url"])
          .where("job.id", "=", job.id)
          .where("job.worker_id", "=", job.workerId)
          .where("job.status", "=", "active")
          .where("job.leased_until", ">", new Date())
          .executeTakeFirst();
  if (!row) throw new BrokerRefusedError(`${job.kind === "fix" ? "Fix" : "Job"} ${job.id} is not held by worker ${job.workerId}`);
  const connection = { id: row.id, provider: row.provider, organization: row.organization, apiUrl: row.api_url };
  // The worker puts the job aside until then, and holds the connection's other jobs back too.
  const wait = pacer?.take(row.id, kit.contentCost?.(connection) ?? 1);
  if (wait !== undefined) throw new RateLimitedError(PACED, wait);
  return kit.provider(connection).mintToken(row.full_name);
}

/** The broker of a process that holds the provider credentials itself (role `all`). */
export function localBroker(db: Db, kit: ProviderKit, pacer?: Pacer): TokenBroker {
  return { tokenFor: (job) => issueToken(db, kit, job, pacer) };
}

/** The broker of a worker: it asks a scheduler over the internal endpoint. */
export function httpBroker(baseUrl: string, internalToken: string, fetchImpl: typeof fetch = fetch): TokenBroker {
  const url = `${baseUrl.replace(/\/+$/, "")}/internal/v1/token`;
  return {
    async tokenFor(job) {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
          body: JSON.stringify({ jobId: job.id, workerId: job.workerId, ...(job.kind === "fix" ? { kind: "fix" } : {}) }),
        });
      } catch (error) {
        throw new ProviderError(`The token broker at ${baseUrl} could not be reached: ${(error as Error).message}`, undefined, true);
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
