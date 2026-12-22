/**
 * Sign-in, sessions and sign-out.
 *
 * A person comes in through a {@link SignInProvider} — GitHub — or by typing an API token into
 * the sign-in page. Either way the browser ends up with one cookie that scripts cannot read and
 * that names a row in the `session` table by a value only the browser holds; the table itself
 * keeps a hash. Nothing of the provider's credentials is kept.
 */
import { randomBytes } from "node:crypto";

import { type AccessPolicy, PERMISSIONS, SignInError, type SignInProvider, type Subject } from "@lanterna-rubra/core";
import {
  audit,
  createSession,
  type Db,
  deleteExpiredSessions,
  endSession,
  findApiToken,
  findSession,
  membershipOf,
  type SessionRow,
} from "@lanterna-rubra/store";
import { z } from "zod";

import type { Logger } from "../log.ts";
import type { Access } from "./access.ts";
import type { ApiToken } from "./app.ts";
import { cookieOf, empty, json, queryOf, redirect, type Register, type Req } from "./http.ts";
import { actorOf, ApiError } from "./route.ts";
import { hashSecret, sameSecret } from "./secrets.ts";

export interface SignInSettings {
  /** The ways in besides an API token. */
  providers?: SignInProvider[];
  /** The address people reach the server at. Decides where a provider sends them back, and which origin may act. */
  publicUrl?: string;
  /** Logins that may always sign in. */
  users?: string[];
  /** Whether a member of a connected organization may sign in. Default: yes. */
  organizationMembers?: boolean;
  /** How long a session lasts without a request. */
  idleMs?: number;
  /** How long a session lasts at most. */
  maxMs?: number;
  /**
   * What decides the four above at each request, in place of them: the newest configuration of
   * the control repo (`followAccess`). Without it they are what they were given as, for good.
   */
  access?: () => Promise<Pick<Access, "users" | "organizationMembers" | "idleMs" | "maxMs">>;
  now?: () => Date;
}

export const DEFAULT_IDLE_MS = 12 * 3_600_000;
export const DEFAULT_MAX_MS = 7 * 24 * 3_600_000;
/** How long a person has between leaving for the provider and coming back. */
const SIGN_IN_MS = 10 * 60_000;

/** A place inside this site to go back to: a path, and nothing that a browser could read as another site. */
export function localPath(value: string | undefined): string {
  if (value === undefined || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
  // No control character either: a browser drops some of them, and what is left can be another site.
  for (let index = 0; index < value.length; index++) if (value.charCodeAt(index) < 0x20) return "/";
  return value;
}

export interface Session {
  subject: Subject;
  row: SessionRow;
}

export interface Auth {
  /** The session of the request's cookie, if it has a good one. */
  session(request: Req): Promise<Session | undefined>;
  /** `GET /api/v1/session`, to be registered behind the API's authentication: who that found. */
  whoAmI(who: { subject: Subject; session?: Session }): Promise<Response>;
  /** Whether a request that would change something comes from this site's own pages. */
  sameOrigin(request: Request): boolean;
}

const sessionBody = z.object({
  subject: z.object({
    kind: z.enum(["user", "token"]),
    id: z.string(),
    login: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    groups: z.array(z.string()),
  }),
  provider: z.string().describe("How the caller came in: `github`, or `token`."),
  permissions: z.array(z.string()).describe("What the caller may do, of the permissions in `x-permissions`."),
  session: z
    .object({ startedAt: z.string(), expiresAt: z.string().describe("The end, whatever the activity."), idleMinutes: z.number().int() })
    .nullable()
    .describe("Null for a request that carries a token instead of a session."),
});
const methodsBody = z.object({
  methods: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      kind: z.enum(["redirect", "token"]).describe("`redirect`: send the browser to `url`. `token`: post an API token to `/auth/token`."),
      url: z.string().optional(),
    }),
  ),
});

/** The operations of this file, for the OpenAPI document: the UI calls nothing that is not described there. */
export const AUTH_OPERATIONS = [
  {
    method: "get",
    path: "/auth/methods",
    summary: "The ways to sign in that this installation offers",
    public: true,
    response: methodsBody,
  },
  {
    method: "get",
    path: "/auth/{provider}/start",
    summary: "Begin signing in: answers with a redirect to the provider. `returnTo` is a path of this site to come back to.",
    public: true,
    redirect: true,
  },
  {
    method: "get",
    path: "/auth/{provider}/callback",
    summary: "Where the provider sends the browser back; answers with a redirect into the site, signed in or with `?error=`",
    public: true,
    redirect: true,
  },
  {
    method: "post",
    path: "/auth/token",
    summary: 'Sign in with an API token: `{"token": "…"}`',
    public: true,
    body: z.object({ token: z.string() }),
  },
  { method: "post", path: "/auth/sign-out", summary: "End the session", public: true },
  { method: "get", path: "/api/v1/session", summary: "Who the caller is and what it may do", public: false, response: sessionBody },
] as const;

export function registerAuth(
  register: Register,
  options: {
    db: Db;
    log: Logger;
    tokens: ApiToken[];
    policy: AccessPolicy;
    signIn?: SignInSettings;
    fail: (error: ApiError) => Response;
    /** Told how each sign-in ended, for whoever counts them. */
    onSignIn?(outcome: "signed_in" | "refused" | "failed" | "expired" | "cancelled"): void;
  },
): Auth {
  const { db, log, tokens, policy, fail } = options;
  const signedIn = (outcome: Parameters<NonNullable<typeof options.onSignIn>>[0]) => options.onSignIn?.(outcome);
  const settings = options.signIn ?? {};
  const providers = new Map((settings.providers ?? []).map((provider) => [provider.id, provider]));
  const fixed = {
    users: settings.users ?? [],
    organizationMembers: settings.organizationMembers ?? true,
    idleMs: settings.idleMs ?? DEFAULT_IDLE_MS,
    maxMs: settings.maxMs ?? DEFAULT_MAX_MS,
  };
  // Asked at every sign-in and every request with a session: who may come in, and for how long, follows the control repo.
  const access = settings.access ?? (() => Promise.resolve(fixed));
  const now = settings.now ?? (() => new Date());
  const publicOrigin = settings.publicUrl === undefined ? undefined : new URL(settings.publicUrl).origin;
  // Over HTTPS the cookies are bound to this host and never sent in the clear.
  const secure = publicOrigin?.startsWith("https://") ?? false;
  const SESSION = secure ? "__Host-lr_session" : "lr_session";
  const PENDING = secure ? "__Host-lr_signin" : "lr_signin";
  const cookie = { httpOnly: true, secure, sameSite: "lax", path: "/" } as const;
  // A cookie is taken back by setting it again, empty and already over, with the attributes it
  // was set with: a browser keeps a `__Host-` cookie that is taken back without `Secure`.
  const forget = (request: Req, name: string) => request.cookies.set(name, "", { ...cookie, maxAge: 0 });

  const originOf = (request: Request) => publicOrigin ?? new URL(request.url).origin;
  const sameOrigin = (request: Request): boolean => {
    const origin = request.headers.get("origin");
    if (origin !== null) return origin === originOf(request);
    // A browser that sends no Origin still says where the request was made from.
    return request.headers.get("sec-fetch-site") === "same-origin";
  };
  const crossSite = () =>
    new ApiError(
      403,
      "forbidden",
      `This request did not come from the site's own pages${publicOrigin === undefined ? " (if the server is behind a proxy, set LR_PUBLIC_URL to the address people use)" : ""}`,
    );

  const subjectOf = (row: SessionRow): Subject => {
    if (row.subject_kind === "token")
      return {
        id: row.subject_id,
        kind: "token",
        ...(row.name === null ? {} : { name: row.name }),
        ...(row.permissions ? { permissions: row.permissions } : {}),
      };
    return {
      id: row.subject_id,
      kind: "user",
      login: row.login,
      ...(row.name === null ? {} : { name: row.name }),
      ...(row.email === null ? {} : { email: row.email }),
      groups: row.groups,
    };
  };

  const session = async (request: Req): Promise<Session | undefined> => {
    const value = cookieOf(request, SESSION);
    if (value === undefined) return undefined;
    const row = await findSession(db, hashSecret(value), now(), (await access()).idleMs);
    if (!row) return undefined;
    if (row.provider === "token") {
      // The token it was opened with must still be configured, under the same name — or, for
      // one that was made here, still be good: not revoked, not run out.
      const configured = tokens.some(
        (candidate) => candidate.name === row.subject_id && hashSecret(candidate.token) === row.credential_hash,
      );
      const made = configured || row.credential_hash === null ? undefined : await findApiToken(db, row.credential_hash, now());
      if (!configured && (!made || `token:${made.id}` !== row.subject_id)) {
        await endSession(db, row.id_hash);
        return undefined;
      }
    }
    return { subject: subjectOf(row), row };
  };

  const open = async (request: Req, values: Omit<Parameters<typeof createSession>[1], "idHash" | "at" | "expiresAt">) => {
    const at = now();
    const value = randomBytes(32).toString("base64url");
    // The longest a session lasts is decided when it is opened, and stays with it.
    const { idleMs, maxMs } = await access();
    await deleteExpiredSessions(db, at, idleMs);
    await createSession(db, { ...values, idHash: hashSecret(value), at, expiresAt: new Date(at.getTime() + maxMs) });
    request.cookies.set(SESSION, value, { ...cookie, maxAge: Math.floor(maxMs / 1000) });
  };

  register("GET", "/auth/methods", () =>
    json({
      methods: [
        ...[...providers.values()].map((provider) => ({
          id: provider.id,
          label: provider.label,
          kind: "redirect" as const,
          url: `/auth/${provider.id}/start`,
        })),
        { id: "token", label: "API token", kind: "token" as const },
      ],
    }),
  );

  const providerOf = (request: Req) => (request.params as { provider: string }).provider;
  const noSuchProvider = (request: Req) =>
    fail(new ApiError(404, "not_found", `There is no sign-in through "${providerOf(request)}" here`));

  register("GET", "/auth/:provider/start", (request) => {
    const provider = providers.get(providerOf(request));
    if (!provider) return noSuchProvider(request);
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const pending = { provider: provider.id, state, verifier, returnTo: localPath(queryOf(request, "returnTo")) };
    request.cookies.set(PENDING, Buffer.from(JSON.stringify(pending)).toString("base64url"), { ...cookie, maxAge: SIGN_IN_MS / 1000 });
    return redirect(
      provider.authorizeUrl({
        redirectUri: `${originOf(request)}/auth/${provider.id}/callback`,
        state,
        challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
      }),
    );
  });

  register("GET", "/auth/:provider/callback", async (request) => {
    const provider = providers.get(providerOf(request));
    if (!provider) return noSuchProvider(request);
    // Whatever happens, the person lands on a page of this site that can say what happened.
    const back = (error: string) => redirect(`/sign-in?error=${error}`);
    const raw = cookieOf(request, PENDING);
    forget(request, PENDING);
    let pending: { provider?: unknown; state?: unknown; verifier?: unknown; returnTo?: unknown } = {};
    try {
      if (raw !== undefined) pending = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    } catch {
      // Treated like no cookie at all.
    }
    const state = queryOf(request, "state");
    // The answer must belong to a sign-in this browser began: otherwise someone else's
    // authorization could be planted here.
    if (
      typeof pending.state !== "string" ||
      typeof pending.verifier !== "string" ||
      pending.provider !== provider.id ||
      state === undefined ||
      !sameSecret(state, pending.state)
    ) {
      signedIn("expired");
      return back("expired");
    }
    const code = queryOf(request, "code");
    if (code === undefined) {
      const cancelled = queryOf(request, "error") === "access_denied";
      signedIn(cancelled ? "cancelled" : "failed");
      return back(cancelled ? "cancelled" : "provider");
    }

    let identity: Awaited<ReturnType<SignInProvider["identify"]>>;
    try {
      identity = await provider.identify({
        code,
        verifier: pending.verifier,
        redirectUri: `${originOf(request)}/auth/${provider.id}/callback`,
      });
    } catch (error) {
      if (!(error instanceof SignInError)) throw error;
      log.warn("sign-in failed at the provider", { provider: provider.id, error: error.message });
      signedIn("failed");
      return back("provider");
    }
    const membership = await membershipOf(db, identity.provider, identity.login);
    const admitted = await access();
    const named = admitted.users.some((login) => login.toLowerCase() === identity.login.toLowerCase());
    const subjectId = `${identity.provider}:${identity.id}`;
    const actor = actorOf({ id: subjectId, kind: "user", login: identity.login });
    if (!named && !(admitted.organizationMembers && membership.member)) {
      await audit(db, {
        actor,
        action: "signin.refused",
        detail: { provider: identity.provider, reason: "not a member, and not named in access.signIn.users" },
      });
      signedIn("refused");
      return back("not_allowed");
    }
    await open(request, {
      provider: identity.provider,
      subjectKind: "user",
      subjectId,
      login: identity.login,
      ...(identity.name === undefined ? {} : { name: identity.name }),
      ...(identity.email === undefined ? {} : { email: identity.email }),
      ...(identity.avatarUrl === undefined ? {} : { avatarUrl: identity.avatarUrl }),
      groups: membership.groups,
    });
    await audit(db, {
      actor,
      action: "signin",
      detail: { provider: identity.provider, organizations: membership.organizations, ...(named ? { named: true } : {}) },
    });
    signedIn("signed_in");
    return redirect(localPath(typeof pending.returnTo === "string" ? pending.returnTo : undefined));
  });

  register("POST", "/auth/token", async (request) => {
    if (!sameOrigin(request)) return fail(crossSite());
    const body = z.object({ token: z.string().min(1) }).safeParse(await request.json().catch(() => undefined));
    if (!body.success) return fail(new ApiError(400, "invalid_request", 'Expected {"token": "…"}'));
    // Every configured token is compared, so that timing says nothing about which one matched.
    let match: ApiToken | undefined;
    for (const candidate of tokens) if (sameSecret(body.data.token, candidate.token)) match = candidate;
    if (!match) {
      // Not one of the deployment's: perhaps one that was made here.
      const made = await findApiToken(db, hashSecret(body.data.token), now());
      if (!made) {
        signedIn("refused");
        return fail(new ApiError(401, "unauthorized", "This is not a token the installation knows"));
      }
      const subjectId = `token:${made.id}`;
      await open(request, {
        provider: "token",
        subjectKind: "token",
        subjectId,
        login: made.name,
        name: made.name,
        credentialHash: made.token_hash,
        permissions: made.permissions,
      });
      await audit(db, { actor: `${made.name} (${subjectId})`, action: "signin", detail: { provider: "token" } });
      signedIn("signed_in");
      return empty();
    }
    await open(request, {
      provider: "token",
      subjectKind: "token",
      subjectId: match.name,
      login: match.name,
      credentialHash: hashSecret(match.token),
      ...(match.permissions ? { permissions: match.permissions } : {}),
    });
    await audit(db, { actor: match.name, action: "signin", detail: { provider: "token" } });
    signedIn("signed_in");
    return empty();
  });

  register("POST", "/auth/sign-out", async (request) => {
    if (!sameOrigin(request)) return fail(crossSite());
    const value = cookieOf(request, SESSION);
    forget(request, SESSION);
    if (value !== undefined) {
      const ended = await endSession(db, hashSecret(value));
      if (ended) await audit(db, { actor: actorOf(subjectOf(ended)), action: "signout", detail: { provider: ended.provider } });
    }
    return empty();
  });

  const whoAmI = async ({ subject, session: current }: { subject: Subject; session?: Session }): Promise<Response> => {
    const permissions: string[] = [];
    for (const permission of Object.keys(PERMISSIONS)) {
      if (await policy.can(subject, permission, { type: "installation" })) permissions.push(permission);
    }
    const row = current?.row;
    const { idleMs } = await access();
    return json({
      subject: {
        kind: subject.kind === "user" ? "user" : "token",
        id: subject.id,
        login: subject.login ?? subject.name ?? subject.id,
        name: subject.name ?? null,
        email: subject.email ?? null,
        avatarUrl: row?.avatar_url ?? null,
        groups: [...(subject.groups ?? [])],
      },
      provider: row?.provider ?? "token",
      permissions,
      session: row
        ? { startedAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(), idleMinutes: Math.round(idleMs / 60_000) }
        : null,
    } satisfies z.infer<typeof sessionBody>);
  };

  return { session, sameOrigin, whoAmI };
}
