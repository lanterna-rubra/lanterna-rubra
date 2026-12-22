import {
  type AccessPolicy,
  type AccessResource,
  byPermissions,
  type Permission,
  RateLimitedError,
  type Subject,
} from "@lanterna-rubra/core";
import { type Db, findApiToken, pendingMigrations, ping } from "@lanterna-rubra/store";
import { z } from "zod";

import type { ProviderKit } from "../deps.ts";
import type { Logger } from "../log.ts";
import { BrokerRefusedError, issueToken, type Pacer } from "../run/broker.ts";
import { OFF, parseTraceparent, statusClass, type Telemetry } from "../telemetry/index.ts";
import { registerAuth, type Session, type SignInSettings } from "./auth.ts";
import { registerBadges } from "./badge.ts";
import { type App, type Handler, json, type Method, pathOf, queriesOf, queryOf, type Register, type Req, type Routes } from "./http.ts";
import { openApiDocument } from "./openapi.ts";
import { MANAGED_TOKEN_PREFIX } from "./routes-tokens.ts";
import { ApiError, routes as operations } from "./routes.ts";
import { hashSecret, sameSecret } from "./secrets.ts";
import { createUi, type UiFiles } from "./ui.ts";

export interface ApiToken {
  /** Who the token belongs to. Appears in the audit log; the token itself never does. */
  name: string;
  token: string;
  /** What the token may do; absent for one that may do whatever the policy allows. */
  permissions?: readonly string[];
}

export interface AppOptions {
  db: Db;
  log: Logger;
  /** What the process measures and traces. Nothing, unless it was handed something. */
  telemetry?: Telemetry;
  /** Serve `/api/v1`. */
  api?: {
    tokens: ApiToken[];
    policy?: AccessPolicy;
    signIn?: SignInSettings;
    /** Serve score badges without sign-in (S15). A function is asked at every request: the control repo may change the answer. */
    badges?: boolean | (() => Promise<boolean>);
  };
  /** Serve the web UI: its built files, by served path. Without an `index.html` among them, none is served. */
  ui?: UiFiles;
  /** Serve the token broker under `/internal/v1`, for workers. Only where provider credentials live. */
  broker?: { kit: ProviderKit; internalToken: string; pacer?: Pacer };
  /** Extra readiness conditions of the role this process plays. */
  ready?: () => Promise<string | undefined> | string | undefined;
}

function bearer(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return match?.[1];
}

function issuesOf(error: z.ZodError, prefix: string): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({ path: [prefix, ...issue.path.map(String)].filter(Boolean).join("."), message: issue.message }));
}

/** Who a request of the API was found to come from. */
interface Who {
  subject: Subject;
  session?: Session;
}

/** Methods that change nothing, and so need no proof of where they come from. */
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/** Whether a list was asked for as CSV: `?format=csv`, or an `Accept` header that prefers it. */
export function wantsCsv(format: string | undefined, accept: string | undefined): boolean {
  if (format !== undefined) return format.toLowerCase() === "csv";
  return accept !== undefined && /^\s*text\/csv\b/i.test(accept);
}

/**
 * The items of a list as CSV (RFC 4180): one column per field, in the order the fields first
 * appear; a nested value as JSON. A cell that a spreadsheet would read as a formula is prefixed
 * with an apostrophe, so that opening an export never runs anything.
 */
export function toCsv(items: ReadonlyArray<Record<string, unknown>>): string {
  const columns: string[] = [];
  for (const item of items) for (const key of Object.keys(item)) if (!columns.includes(key)) columns.push(key);
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    let text = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
    if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return `${[columns.map(cell).join(","), ...items.map((item) => columns.map((column) => cell(item[column])).join(","))].join("\r\n")}\r\n`;
}

/** The HTTP surface of a server process: health for every role, the API and the broker where enabled. */
export function createApp(options: AppOptions): App {
  const fail = (error: ApiError, headers: Record<string, string> = {}) =>
    json(
      { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } },
      error.status,
      headers,
    );
  const notPartOfThis = (request: Request) =>
    fail(new ApiError(404, "not_found", `${request.method} ${pathOf(request)} is not part of this API`));

  /** Whatever a handler throws is answered here: what it meant to say, or that the server could not. */
  const guarded =
    (handler: Handler): Handler =>
    async (request) => {
      try {
        return await handler(request);
      } catch (error) {
        if (error instanceof ApiError) return fail(error);
        options.log.error("request failed", { method: request.method, path: pathOf(request), error: (error as Error).message });
        return fail(new ApiError(500, "internal", "The server could not answer this request"));
      }
    };

  const { metrics, tracer } = options.telemetry ?? OFF;
  /**
   * Count and time what a route answers — under the pattern it was registered with, never the
   * address that was asked for: an address names a repository, and the series would grow with
   * the estate.
   */
  const measured =
    (route: string, handler: Handler): Handler =>
    async (request) => {
      const began = performance.now();
      let status = 500;
      try {
        const response = await handler(request);
        status = response.status;
        return response;
      } finally {
        metrics.httpRequests.inc({ route, method: request.method, class: statusClass(status) });
        metrics.httpSeconds.observe({}, (performance.now() - began) / 1000);
      }
    };

  const routes: Routes = {};
  const register: Register = (method, path, handler) => {
    const methods = (routes[path] ??= {}) as Partial<Record<Method, Handler>>;
    methods[method] = measured(path, guarded(handler));
  };

  const ui = options.ui ? createUi(options.ui) : undefined;
  // The UI finds its own way among its pages: every address that is not the server's is its page.
  const fallback = measured("*", (request: Request) => ui?.page(request) ?? notPartOfThis(request)) as (
    request: Request,
  ) => Promise<Response>;
  if (ui) {
    const asset: Handler = (request) => ui.asset(request) ?? notPartOfThis(request);
    register("GET", "/assets/*", asset);
    register("HEAD", "/assets/*", asset);
  }

  // Liveness: the process is up. Readiness: it can do its work.
  register("GET", "/healthz", () => json({ status: "ok" }));
  register("GET", "/readyz", async () => {
    try {
      await ping(options.db);
      const pending = await pendingMigrations(options.db);
      if (pending.length > 0)
        return json(
          { status: "unavailable", reason: `the database schema is behind: run the "migrate" role (${pending.join(", ")})` },
          503,
        );
      const reason = await options.ready?.();
      if (reason !== undefined) return json({ status: "unavailable", reason }, 503);
      return json({ status: "ok" });
    } catch {
      return json({ status: "unavailable", reason: "the database cannot be reached" }, 503);
    }
  });

  if (options.api) {
    const { tokens } = options.api;
    const policy = options.api.policy ?? byPermissions;
    const document = openApiDocument();
    register("GET", "/api/v1/openapi.json", () => json(document));
    const configured = options.api.badges ?? false;
    const badgesNow = typeof configured === "function" ? configured : () => Promise.resolve(configured);
    registerBadges(register, { db: options.db, enabled: badgesNow, fail });

    const auth = registerAuth(register, {
      db: options.db,
      log: options.log,
      onSignIn: (outcome) => metrics.signIns.inc({ outcome }),
      tokens,
      policy,
      fail,
      ...(options.api.signIn ? { signIn: options.api.signIn } : {}),
    });

    /** Who a request comes from: by its token, or by the session of its cookie. Or the refusal. */
    const identify = async (request: Req): Promise<Who | Response> => {
      const presented = bearer(request);
      let subject: Subject | undefined;
      let session: Session | undefined;
      if (presented !== undefined) {
        // Every configured token is compared, so that timing says nothing about which one matched.
        for (const candidate of tokens) {
          if (sameSecret(presented, candidate.token)) {
            subject = { id: candidate.name, kind: "token", ...(candidate.permissions ? { permissions: candidate.permissions } : {}) };
          }
        }
        // Then the tokens people made: found by hash, good until revoked or run out.
        if (!subject && presented.startsWith(MANAGED_TOKEN_PREFIX)) {
          const row = await findApiToken(options.db, hashSecret(presented), new Date());
          if (row) subject = { id: `token:${row.id}`, kind: "token", name: row.name, permissions: row.permissions };
        }
      } else {
        session = await auth.session(request);
        if (session) {
          // A browser sends its cookie along with whatever a page of another site makes it
          // request. What changes something must come from this site's own pages.
          if (!SAFE.has(request.method) && !auth.sameOrigin(request)) {
            return fail(new ApiError(403, "forbidden", "This request did not come from the site's own pages"));
          }
          subject = session.subject;
        }
      }
      if (!subject) {
        return fail(new ApiError(401, "unauthorized", "Sign in, or send a valid token as Authorization: Bearer <token>"), {
          "www-authenticate": 'Bearer realm="lanterna-rubra"',
        });
      }
      return { subject, ...(session ? { session } : {}) };
    };
    /** Nothing registered through this is reached without a known token or a session. */
    const authenticated =
      (handler: (request: Req, who: Who) => Response | Promise<Response>): Handler =>
      async (request) => {
        const who = await identify(request);
        return who instanceof Response ? who : handler(request, who);
      };

    // An address under the API that is no operation is answered like one: only to whoever is
    // let in, so that nobody else learns which addresses exist.
    const unknown = measured("/api/v1/*", guarded(authenticated((request) => notPartOfThis(request))));
    routes["/api/v1"] = unknown;
    routes["/api/v1/*"] = unknown;

    register(
      "GET",
      "/api/v1/session",
      authenticated((_request, who) => auth.whoAmI(who)),
    );

    for (const route of operations) {
      register(
        route.method.toUpperCase() as Method,
        `/api/v1${route.path.replace(/\{(\w+)\}/g, ":$1")}`,
        authenticated(async (request, { subject }) => {
          const path = pathOf(request);
          const params = route.params ? route.params.safeParse(request.params) : undefined;
          if (params && !params.success) throw new ApiError(404, "not_found", `${path} does not exist`, issuesOf(params.error, ""));
          // One question per thing and request, however many items name it.
          const answers = new Map<string, Promise<boolean>>();
          const allowed = (resource: AccessResource): Promise<boolean> => {
            const key = `${resource.type}\n${resource.id ?? ""}`;
            let answer = answers.get(key);
            if (answer === undefined) {
              answer = Promise.resolve(policy.can(subject, route.permission, resource));
              answers.set(key, answer);
            }
            return answer;
          };
          // First the kind of thing: may this subject do this at all.
          if (!(await allowed({ type: route.resource }))) {
            throw new ApiError(403, "forbidden", `Not permitted: ${route.permission}`);
          }
          // Then the one thing. What may not be seen is answered like what does not exist, so
          // that a refusal says nothing about what is there.
          const resourceId = (params?.data as { id?: unknown } | undefined)?.id;
          if (resourceId !== undefined && !(await allowed({ type: route.resource, id: String(resourceId) }))) {
            throw new ApiError(404, "not_found", `${path} does not exist`);
          }
          let query: unknown;
          if (route.query) {
            const parsed = route.query.safeParse(queriesOf(request));
            if (!parsed.success) throw new ApiError(400, "invalid_request", "The query is not valid", issuesOf(parsed.error, ""));
            query = parsed.data;
          }
          let body: unknown;
          if (route.body) {
            const text = await request.text();
            let sent: unknown = {};
            if (text.trim() !== "") {
              try {
                sent = JSON.parse(text);
              } catch {
                throw new ApiError(400, "invalid_request", "The body is not valid JSON");
              }
            }
            const parsed = route.body.safeParse(sent);
            if (!parsed.success) throw new ApiError(400, "invalid_request", "The body is not valid", issuesOf(parsed.error, ""));
            body = parsed.data;
          }
          const may = async (permission: Permission) => Boolean(await policy.can(subject, permission, { type: "installation" }));
          let result = await route.handler({ db: options.db, subject, may, badges: badgesNow, params: params?.data, query, body });
          // A list is asked about item by item: what the policy hides from the subject is left out
          // of every list, whatever the list is of.
          const listed = (result as { items?: unknown }).items;
          if (route.itemResource && Array.isArray(listed)) {
            const visible: unknown[] = [];
            for (const item of listed) {
              const resource = route.itemResource(item);
              if (resource === undefined || (await allowed(resource))) visible.push(item);
            }
            if (visible.length !== listed.length) result = { ...(result as object), items: visible };
          }
          if (route.redact) result = await route.redact(result, allowed);
          // Every list is also a table: the same operation, asked for as CSV.
          const items = (result as { items?: unknown }).items;
          if (Array.isArray(items) && wantsCsv(queryOf(request, "format"), request.headers.get("accept") ?? undefined)) {
            const next = (result as { nextCursor?: string | null }).nextCursor;
            return new Response(toCsv(items as Array<Record<string, unknown>>), {
              headers: { "content-type": "text/csv; charset=utf-8", ...(typeof next === "string" ? { "x-next-cursor": next } : {}) },
            });
          }
          return json(result, route.status ?? 200);
        }),
      );
    }
  }

  if (options.broker) {
    const { kit, internalToken, pacer } = options.broker;
    const asked = z.object({
      jobId: z.number().int().positive(),
      workerId: z.string().min(1).max(200),
      kind: z.enum(["job", "fix"]).optional(),
    });
    register("POST", "/internal/v1/token", async (request) => {
      const presented = bearer(request);
      if (presented === undefined || !sameSecret(presented, internalToken))
        return fail(new ApiError(401, "unauthorized", "The internal token is missing or wrong"));
      const parsed = asked.safeParse(await request.json().catch(() => undefined));
      if (!parsed.success) return fail(new ApiError(400, "invalid_request", "Expected { jobId, workerId }"));
      // The worker says which span it asks from. What is done here for it is sent when the
      // worker has decided to send its own: a night of jobs that went well leaves no spans here either.
      const asking = parseTraceparent(request.headers.get("traceparent"));
      const issue = () =>
        issueToken(
          options.db,
          kit,
          { id: parsed.data.jobId, workerId: parsed.data.workerId, ...(parsed.data.kind ? { kind: parsed.data.kind } : {}) },
          pacer,
        );
      try {
        // The answer is a credential: it is returned and never logged.
        return json(
          asking?.sampled
            ? await tracer.span(
                "token issue",
                {
                  parent: asking,
                  kind: "server",
                  attributes: { "lr.job.id": parsed.data.jobId, "lr.token.for": parsed.data.kind ?? "job" },
                },
                issue,
              )
            : await issue(),
        );
      } catch (error) {
        if (error instanceof BrokerRefusedError) return fail(new ApiError(403, "forbidden", error.message));
        if (error instanceof RateLimitedError)
          return json(
            { error: { code: "rate_limited", message: error.message, resource: error.resource, resetAt: error.resetAt.toISOString() } },
            429,
          );
        options.log.warn("token could not be issued", { job: parsed.data.jobId, error: (error as Error).message });
        return fail(new ApiError(503, "unavailable", `The provider did not issue a token: ${(error as Error).message}`));
      }
    });
  }

  return {
    routes,
    fallback,
    serve: ({ hostname, port }) => Bun.serve({ hostname, port, routes: routes as never, fetch: fallback }),
  };
}
