import { createHash, timingSafeEqual } from "node:crypto";

import {
  type AccessPolicy,
  type AccessResource,
  byPermissions,
  type Permission,
  RateLimitedError,
  type Subject,
} from "@lanterna-rubra/core";
import { type Db, findApiToken, pendingMigrations, ping } from "@lanterna-rubra/store";
import { type Context, Hono } from "hono";
import { z } from "zod";

import { BrokerRefusedError, issueToken, type Pacer } from "../broker.ts";
import type { ProviderKit } from "../deps.ts";
import type { Logger } from "../log.ts";
import { registerAuth, type Session, type SignInSettings } from "./auth.ts";
import { registerBadges } from "./badge.ts";
import { openApiDocument } from "./openapi.ts";
import { hashToken, MANAGED_TOKEN_PREFIX } from "./routes-tokens.ts";
import { ApiError, routes } from "./routes.ts";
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
  /** Serve `/api/v1`. */
  api?: {
    tokens: ApiToken[];
    policy?: AccessPolicy;
    signIn?: SignInSettings;
    /** Serve score badges without sign-in (S15). */ badges?: boolean;
  };
  /** Serve the web UI: its built files, by served path. Without an `index.html` among them, none is served. */
  ui?: UiFiles;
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

type Env = { Variables: { subject: Subject; session?: Session } };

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
export function createApp(options: AppOptions): Hono<Env> {
  const app = new Hono<Env>();
  const fail = (c: Context, error: ApiError) =>
    c.json({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } }, error.status);

  app.onError((error, c) => {
    if (error instanceof ApiError) return fail(c, error);
    options.log.error("request failed", { method: c.req.method, path: c.req.path, error: (error as Error).message });
    return fail(c, new ApiError(500, "internal", "The server could not answer this request"));
  });
  const ui = options.ui ? createUi(options.ui) : undefined;
  // The UI finds its own way among its pages: every address that is not the server's is its page.
  app.notFound((c) => ui?.page(c) ?? fail(c, new ApiError(404, "not_found", `${c.req.method} ${c.req.path} is not part of this API`)));
  if (ui) app.on(["GET", "HEAD"], "/assets/*", (c) => ui.asset(c) ?? c.notFound());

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
    const policy = options.api.policy ?? byPermissions;
    const document = openApiDocument();
    app.get("/api/v1/openapi.json", (c) => c.json(document));
    const badges = options.api.badges ?? false;
    registerBadges(app, { db: options.db, enabled: badges, fail });

    const auth = registerAuth(app, {
      db: options.db,
      log: options.log,
      tokens,
      policy,
      fail,
      ...(options.api.signIn ? { signIn: options.api.signIn } : {}),
    });

    // Nothing below this line is reached without a known token or a session.
    app.use("/api/v1/*", async (c, next) => {
      if (c.req.path === "/api/v1/openapi.json") return next();
      const presented = bearer(c);
      let subject: Subject | undefined;
      if (presented !== undefined) {
        // Every configured token is compared, so that timing says nothing about which one matched.
        for (const candidate of tokens) {
          if (sameSecret(presented, candidate.token)) {
            subject = { id: candidate.name, kind: "token", ...(candidate.permissions ? { permissions: candidate.permissions } : {}) };
          }
        }
        // Then the tokens people made: found by hash, good until revoked or run out.
        if (!subject && presented.startsWith(MANAGED_TOKEN_PREFIX)) {
          const row = await findApiToken(options.db, hashToken(presented), new Date());
          if (row) subject = { id: `token:${row.id}`, kind: "token", name: row.name, permissions: row.permissions };
        }
      } else {
        const session = await auth.session(c);
        if (session) {
          // A browser sends its cookie along with whatever a page of another site makes it
          // request. What changes something must come from this site's own pages.
          if (!SAFE.has(c.req.method) && !auth.sameOrigin(c)) {
            return fail(c, new ApiError(403, "forbidden", "This request did not come from the site's own pages"));
          }
          subject = session.subject;
          c.set("session", session);
        }
      }
      if (!subject) {
        c.header("www-authenticate", 'Bearer realm="lanterna-rubra"');
        return fail(c, new ApiError(401, "unauthorized", "Sign in, or send a valid token as Authorization: Bearer <token>"));
      }
      c.set("subject", subject);
      await next();
    });
    app.get("/api/v1/session", auth.whoAmI);

    for (const route of routes) {
      app.on(route.method.toUpperCase(), `/api/v1${route.path.replace(/\{(\w+)\}/g, ":$1")}`, async (c) => {
        const subject = c.get("subject");
        const params = route.params ? route.params.safeParse(c.req.param()) : undefined;
        if (params && !params.success) throw new ApiError(404, "not_found", `${c.req.path} does not exist`, issuesOf(params.error, ""));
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
          throw new ApiError(404, "not_found", `${c.req.path} does not exist`);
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
        const may = async (permission: Permission) => Boolean(await policy.can(subject, permission, { type: "installation" }));
        let result = await route.handler({ db: options.db, subject, may, badges, params: params?.data, query, body });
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
        if (Array.isArray(items) && wantsCsv(c.req.query("format"), c.req.header("accept"))) {
          const next = (result as { nextCursor?: string | null }).nextCursor;
          if (typeof next === "string") c.header("x-next-cursor", next);
          c.header("content-type", "text/csv; charset=utf-8");
          return c.body(toCsv(items as Array<Record<string, unknown>>));
        }
        return c.json(result as object, route.status ?? 200);
      });
    }
  }

  if (options.broker) {
    const { kit, internalToken, pacer } = options.broker;
    const request = z.object({
      jobId: z.number().int().positive(),
      workerId: z.string().min(1).max(200),
      kind: z.enum(["job", "fix"]).optional(),
    });
    app.post("/internal/v1/token", async (c) => {
      const presented = bearer(c);
      if (presented === undefined || !sameSecret(presented, internalToken))
        return fail(c, new ApiError(401, "unauthorized", "The internal token is missing or wrong"));
      const parsed = request.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return fail(c, new ApiError(400, "invalid_request", "Expected { jobId, workerId }"));
      try {
        // The answer is a credential: it is returned and never logged.
        return c.json(
          await issueToken(
            options.db,
            kit,
            { id: parsed.data.jobId, workerId: parsed.data.workerId, ...(parsed.data.kind ? { kind: parsed.data.kind } : {}) },
            pacer,
          ),
        );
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
