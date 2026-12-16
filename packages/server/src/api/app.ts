import { createHash, timingSafeEqual } from "node:crypto";

import { type AccessPolicy, allowAuthenticated, RateLimitedError, type Subject } from "@lanterna-rubra/core";
import { type Db, pendingMigrations, ping } from "@lanterna-rubra/store";
import { type Context, Hono } from "hono";
import { z } from "zod";

import { BrokerRefusedError, issueToken, type Pacer } from "../broker.ts";
import type { ProviderKit } from "../deps.ts";
import type { Logger } from "../log.ts";
import { openApiDocument } from "./openapi.ts";
import { ApiError, routes } from "./routes.ts";

export interface ApiToken {
  /** Who the token belongs to. Appears in the audit log; the token itself never does. */
  name: string;
  token: string;
}

export interface AppOptions {
  db: Db;
  log: Logger;
  /** Serve `/api/v1`. */
  api?: { tokens: ApiToken[]; policy?: AccessPolicy };
  /** Serve the token broker under `/internal/v1`, for workers. Only where provider credentials live. */
  broker?: { kit: ProviderKit; internalToken: string; pacer?: Pacer };
  /** Extra readiness conditions of the role this process plays. */
  ready?: () => Promise<string | undefined> | string | undefined;
}

const digest = (value: string) => createHash("sha256").update(value).digest();
/** Compare two secrets without revealing, through timing, how much of a guess was right. */
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function bearer(c: Context): string | undefined {
  const header = c.req.header("authorization");
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return match?.[1];
}

function issuesOf(error: z.ZodError, prefix: string): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({ path: [prefix, ...issue.path.map(String)].filter(Boolean).join("."), message: issue.message }));
}

type Env = { Variables: { subject: Subject } };

/** The HTTP surface of a server process: health for every role, the API and the broker where enabled. */
export function createApp(options: AppOptions): Hono<Env> {
  const app = new Hono<Env>();
  const fail = (c: Context, error: ApiError) =>
    c.json({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } }, error.status);

  app.onError((error, c) => {
    if (error instanceof ApiError) return fail(c, error);
    options.log.error("request failed", { method: c.req.method, path: c.req.path, error: (error as Error).message });
    return fail(c, new ApiError(500, "internal", "The server could not answer this request"));
  });
  app.notFound((c) => fail(c, new ApiError(404, "not_found", `${c.req.method} ${c.req.path} is not part of this API`)));

  // Liveness: the process is up. Readiness: it can do its work.
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.get("/readyz", async (c) => {
    try {
      await ping(options.db);
      const pending = await pendingMigrations(options.db);
      if (pending.length > 0)
        return c.json(
          { status: "unavailable", reason: `the database schema is behind: run the "migrate" role (${pending.join(", ")})` },
          503,
        );
      const reason = await options.ready?.();
      if (reason !== undefined) return c.json({ status: "unavailable", reason }, 503);
      return c.json({ status: "ok" });
    } catch {
      return c.json({ status: "unavailable", reason: "the database cannot be reached" }, 503);
    }
  });

  if (options.api) {
    const { tokens } = options.api;
    const policy = options.api.policy ?? allowAuthenticated;
    const document = openApiDocument();
    app.get("/api/v1/openapi.json", (c) => c.json(document));

    // Nothing below this line is reached without a known token.
    app.use("/api/v1/*", async (c, next) => {
      if (c.req.path === "/api/v1/openapi.json") return next();
      const presented = bearer(c);
      let subject: Subject | undefined;
      // Every configured token is compared, so that timing says nothing about which one matched.
      for (const candidate of tokens)
        if (presented !== undefined && sameSecret(presented, candidate.token)) subject = { id: candidate.name, kind: "token" };
      if (!subject) {
        c.header("www-authenticate", 'Bearer realm="lanterna-rubra"');
        return fail(c, new ApiError(401, "unauthorized", "Send a valid token as Authorization: Bearer <token>"));
      }
      c.set("subject", subject);
      await next();
    });

    for (const route of routes) {
      app.on(route.method.toUpperCase(), `/api/v1${route.path.replace(/\{(\w+)\}/g, ":$1")}`, async (c) => {
        const subject = c.get("subject");
        const params = route.params ? route.params.safeParse(c.req.param()) : undefined;
        if (params && !params.success) throw new ApiError(404, "not_found", `${c.req.path} does not exist`, issuesOf(params.error, ""));
        const resourceId = (params?.data as { id?: unknown } | undefined)?.id;
        if (
          !(await policy.can(
            subject,
            route.action,
            resourceId === undefined ? { type: route.resource } : { type: route.resource, id: String(resourceId) },
          ))
        ) {
          throw new ApiError(403, "forbidden", `This token may not perform ${route.action}`);
        }
        let query: unknown;
        if (route.query) {
          const raw: Record<string, string | string[]> = {};
          for (const [name, values] of Object.entries(c.req.queries())) {
            if (values !== undefined) raw[name] = values.length === 1 ? (values[0] as string) : values;
          }
          const parsed = route.query.safeParse(raw);
          if (!parsed.success) throw new ApiError(400, "invalid_request", "The query is not valid", issuesOf(parsed.error, ""));
          query = parsed.data;
        }
        let body: unknown;
        if (route.body) {
          const text = await c.req.text();
          let json: unknown = {};
          if (text.trim() !== "") {
            try {
              json = JSON.parse(text);
            } catch {
              throw new ApiError(400, "invalid_request", "The body is not valid JSON");
            }
          }
          const parsed = route.body.safeParse(json);
          if (!parsed.success) throw new ApiError(400, "invalid_request", "The body is not valid", issuesOf(parsed.error, ""));
          body = parsed.data;
        }
        const result = await route.handler({ db: options.db, subject, params: params?.data, query, body });
        return c.json(result as object, route.status ?? 200);
      });
    }
  }

  if (options.broker) {
    const { kit, internalToken, pacer } = options.broker;
    const request = z.object({ jobId: z.number().int().positive(), workerId: z.string().min(1).max(200) });
    app.post("/internal/v1/token", async (c) => {
      const presented = bearer(c);
      if (presented === undefined || !sameSecret(presented, internalToken))
        return fail(c, new ApiError(401, "unauthorized", "The internal token is missing or wrong"));
      const parsed = request.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return fail(c, new ApiError(400, "invalid_request", "Expected { jobId, workerId }"));
      try {
        // The answer is a credential: it is returned and never logged.
        return c.json(await issueToken(options.db, kit, { id: parsed.data.jobId, workerId: parsed.data.workerId }, pacer));
      } catch (error) {
        if (error instanceof BrokerRefusedError) return fail(c, new ApiError(403, "forbidden", error.message));
        if (error instanceof RateLimitedError)
          return c.json(
            { error: { code: "rate_limited", message: error.message, resource: error.resource, resetAt: error.resetAt.toISOString() } },
            429,
          );
        options.log.warn("token could not be issued", { job: parsed.data.jobId, error: (error as Error).message });
        return fail(c, new ApiError(503, "unavailable", `The provider did not issue a token: ${(error as Error).message}`));
      }
    });
  }
  return app;
}
