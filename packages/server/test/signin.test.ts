/**
 * Signing in through GitHub and with an API token, sessions, and what protects them
 * (M2 AUT2, AUT3, AUT7, AUT8, AUT9, HTTP6, Z8), against the stand-in for GitHub — which plays
 * the web application flow of a GitHub App as GitHub's documentation describes it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { PERMISSIONS, SignInError } from "@lanterna-rubra/core";
import { githubSignIn } from "@lanterna-rubra/provider-github";
import { FakeGitHub } from "@lanterna-rubra/provider-github/fake";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { AUTH_OPERATIONS, localPath, type SignInSettings } from "../src/api/auth.ts";
import { openApiDocument } from "../src/api/openapi.ts";
import { silentLogger } from "../src/log.ts";
import { createTelemetry } from "../src/telemetry/index.ts";
import { type ApiToken, createApp } from "./app.ts";
import { parseMetrics } from "./metrics-page.ts";
import { API_TOKEN } from "./support.ts";

// Responses are checked by the assertions, not by the compiler.
type Json = any;

const SITE = "http://lr.test";
const CALLBACK = `${SITE}/auth/github/callback`;
const LIMITED = "limited-token-0123456789";
const TOKENS: ApiToken[] = [
  { name: "ops", token: API_TOKEN },
  { name: "reader", token: LIMITED, permissions: ["status:read", "runs:read"] },
];

/** What a browser keeps between requests: its cookies, by name. */
class Browser {
  readonly cookies = new Map<string, string>();
  /** The attributes each cookie was last set with. */
  readonly attributes = new Map<string, string>();

  constructor(
    private readonly app: ReturnType<typeof createApp>,
    private readonly site = SITE,
  ) {}

  async request(path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> {
    const headers: Record<string, string> = { ...init.headers };
    if (this.cookies.size > 0) headers.cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    if (init.body !== undefined) headers["content-type"] = "application/json";
    const response = await this.app.request(path.startsWith("http") ? path : `${this.site}${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...rest] = line.split(";");
      const name = pair.slice(0, pair.indexOf("=")).trim();
      const value = pair.slice(pair.indexOf("=") + 1);
      this.attributes.set(name, rest.join(";").toLowerCase());
      if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  /** A request as the site's own pages make it. */
  own(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    return this.request(path, { ...init, headers: { origin: this.site } });
  }

  /** Click "Sign in with GitHub" and follow the browser all the way back. The address it ends on. */
  async signInWithGitHub(returnTo?: string): Promise<{ landed: string; authorize: URL }> {
    const start = await this.request(`/auth/github/start${returnTo === undefined ? "" : `?returnTo=${encodeURIComponent(returnTo)}`}`);
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location") as string);
    // GitHub's own page: a real HTTP request to the stand-in, which approves or refuses at once.
    const github = await fetch(authorize, { redirect: "manual" });
    expect(github.status).toBe(302);
    const callback = await this.request(github.headers.get("location") as string);
    expect(callback.status).toBe(302);
    return { landed: callback.headers.get("location") as string, authorize };
  }
}

describe("signing in", () => {
  let fake: FakeGitHub;
  let database: TestDatabase;
  let now = new Date("2027-03-01T08:00:00Z");

  const settings = (extra: Partial<SignInSettings> = {}): SignInSettings => ({
    providers: [githubSignIn({ clientId: fake.oauth.clientId, clientSecret: fake.oauth.clientSecret, apiUrl: fake.url })],
    publicUrl: SITE,
    now: () => now,
    ...extra,
  });
  const appWith = (extra: Partial<SignInSettings> = {}, tokens = TOKENS) =>
    createApp({ db: database.db, log: silentLogger, api: { tokens, signIn: settings(extra) } });
  const browser = (extra: Partial<SignInSettings> = {}) => new Browser(appWith(extra));
  const auditLog = async () =>
    (await database.db.selectFrom("audit_log").select(["actor", "action", "detail"]).orderBy("id").execute()).map(
      // The database returns the keys of a detail in an order of its own.
      (row) => `${row.actor} ${row.action}${row.detail ? ` ${JSON.stringify(Object.fromEntries(Object.entries(row.detail).sort()))}` : ""}`,
    );
  const sessions = () => database.db.selectFrom("session").selectAll().execute();
  const signedInAs = (user: Partial<FakeGitHub["oauth"]["user"]>) => {
    fake.oauth.user = {
      id: 1001,
      login: "alice",
      name: "Alice Example",
      email: null,
      avatar_url: "https://avatars.example/u/1001",
      ...user,
    };
  };

  beforeAll(async () => {
    fake = new FakeGitHub({ owner: "acme" }).start();
    fake.oauth.callbackUrls = [CALLBACK, "https://lanterna.example.com/auth/github/callback"];
    database = await testDatabase();
    await database.db
      .insertInto("connection")
      .values([
        {
          id: "acme",
          provider: "github",
          organization: "acme",
          directory: JSON.stringify({ members: ["Alice", "bob"], teams: { platform: ["alice"], docs: ["bob"] } }),
        },
        // A personal account: it has no members to list.
        { id: "personal", provider: "github", organization: "Carol" },
        { id: "elsewhere", provider: "azure-devops", organization: "contoso", directory: JSON.stringify({ members: ["mallory"] }) },
      ])
      .execute();
  });
  afterAll(async () => {
    await fake.stop();
    await database.close();
  });
  beforeEach(async () => {
    now = new Date("2027-03-01T08:00:00Z");
    fake.oauth.approves = true;
    signedInAs({});
    await database.db.deleteFrom("session").execute();
    await database.db.deleteFrom("audit_log").execute();
    fake.userTokens.clear();
    fake.revokedUserTokens.length = 0;
    fake.resetCounters();
  });

  test("the ways in are listed for the sign-in page; without a provider there is only the token", async () => {
    expect(await (await browser().request("/auth/methods")).json()).toEqual({
      methods: [
        { id: "github", label: "GitHub", kind: "redirect", url: "/auth/github/start" },
        { id: "token", label: "API token", kind: "token" },
      ],
    });
    const plain = new Browser(createApp({ db: database.db, log: silentLogger, api: { tokens: TOKENS } }));
    expect(await (await plain.request("/auth/methods")).json()).toEqual({ methods: [{ id: "token", label: "API token", kind: "token" }] });
    expect((await plain.request("/auth/github/start")).status).toBe(404);
    expect((await plain.request("/auth/github/callback?code=x&state=y")).status).toBe(404);
  });

  test("AUT9: a member of a connected organization signs in through GitHub and gets a session", async () => {
    const chrome = browser();
    expect((await chrome.request("/api/v1/session")).status).toBe(401);

    const { landed, authorize } = await chrome.signInWithGitHub("/repositories?grade=F");
    // What GitHub was asked: this App, this callback, a state, and a PKCE challenge — and no more.
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${fake.url}/login/oauth/authorize`);
    expect(Object.fromEntries(authorize.searchParams)).toEqual({
      client_id: fake.oauth.clientId,
      redirect_uri: CALLBACK,
      state: expect.stringMatching(/^[\w-]{32}$/),
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: "S256",
    });
    expect(landed).toBe("/repositories?grade=F");

    // One cookie is left, and a script cannot read it.
    expect([...chrome.cookies.keys()]).toEqual(["lr_session"]);
    expect(chrome.attributes.get("lr_session")).toContain("httponly");
    expect(chrome.attributes.get("lr_session")).toContain("samesite=lax");
    expect(chrome.attributes.get("lr_session")).toContain("path=/");

    const who = (await (await chrome.request("/api/v1/session")).json()) as Json;
    expect(who).toEqual({
      subject: {
        kind: "user",
        id: "github:1001",
        login: "alice",
        name: "Alice Example",
        email: null,
        avatarUrl: "https://avatars.example/u/1001",
        // The organization's teams, as the inventory read them.
        groups: ["acme/platform"],
      },
      provider: "github",
      permissions: Object.keys(PERMISSIONS),
      session: { startedAt: "2027-03-01T08:00:00.000Z", expiresAt: "2027-03-08T08:00:00.000Z", idleMinutes: 720 },
    });
    // The session opens the API.
    expect((await chrome.request("/api/v1/status")).status).toBe(200);

    // GitHub's token was used once and revoked; nothing of it is kept.
    expect(fake.requests).toMatchObject({ "oauth.authorize": 1, "oauth.token": 1, "oauth.user": 1, "oauth.revoke": 1 });
    expect(fake.userTokens.size).toBe(0);
    expect(fake.revokedUserTokens).toHaveLength(1);
    const stored = JSON.stringify(await sessions());
    expect(stored).not.toContain("ghu_");
    // Nor is the cookie: the table holds its hash.
    const cookie = chrome.cookies.get("lr_session") as string;
    expect(stored).not.toContain(cookie);
    expect((await sessions())[0]?.id_hash).toBe(createHash("sha256").update(cookie).digest("hex"));

    expect(await auditLog()).toEqual(['alice (github:1001) signin {"organizations":["acme"],"provider":"github"}']);
  });

  test("who may sign in: members, the account a connection belongs to, and the logins that were named", async () => {
    const outcome = async (user: Partial<FakeGitHub["oauth"]["user"]>, extra: Partial<SignInSettings> = {}) => {
      signedInAs(user);
      const chrome = browser(extra);
      const { landed } = await chrome.signInWithGitHub();
      return `${landed} ${(await chrome.request("/api/v1/session")).status}`;
    };
    expect(await outcome({ id: 1002, login: "BOB" })).toBe("/ 200");
    // The owner of a connected personal account.
    expect(await outcome({ id: 1003, login: "carol" })).toBe("/ 200");
    // Has a GitHub account, and nothing to do with this installation.
    expect(await outcome({ id: 1004, login: "dave" })).toBe("/sign-in?error=not_allowed 401");
    // A member of an organization of another provider is not a member here.
    expect(await outcome({ id: 1005, login: "mallory" })).toBe("/sign-in?error=not_allowed 401");
    expect(await outcome({ id: 1004, login: "dave" }, { users: ["Dave"] })).toBe("/ 200");
    // Membership can be switched off, leaving the named logins.
    expect(await outcome({ id: 1002, login: "bob" }, { organizationMembers: false })).toBe("/sign-in?error=not_allowed 401");
    expect(await outcome({ id: 1002, login: "bob" }, { organizationMembers: false, users: ["bob"] })).toBe("/ 200");

    expect((await auditLog()).filter((line) => line.includes("refused"))).toEqual([
      'dave (github:1004) signin.refused {"provider":"github","reason":"not a member, and not named in access.signIn.users"}',
      'mallory (github:1005) signin.refused {"provider":"github","reason":"not a member, and not named in access.signIn.users"}',
      'bob (github:1002) signin.refused {"provider":"github","reason":"not a member, and not named in access.signIn.users"}',
    ]);
    // Whoever was refused left no token behind at GitHub either.
    expect(fake.userTokens.size).toBe(0);
  });

  test("an answer that does not belong to a sign-in this browser began is not used", async () => {
    // Someone begins a sign-in and sends the link they were sent back to — with their own code — to a victim.
    const attacker = browser();
    const start = await attacker.request("/auth/github/start");
    const github = await fetch(start.headers.get("location") as string, { redirect: "manual" });
    const planted = github.headers.get("location") as string;

    const victim = browser();
    const answer = await victim.request(planted);
    expect(answer.headers.get("location")).toBe("/sign-in?error=expired");
    expect(victim.cookies.size).toBe(0);
    // The code was not even exchanged.
    expect(fake.requests["oauth.token"] ?? 0).toBe(0);

    // The same when the victim has a sign-in of their own under way: the state differs.
    await victim.request("/auth/github/start");
    expect((await victim.request(planted)).headers.get("location")).toBe("/sign-in?error=expired");
    expect(fake.requests["oauth.token"] ?? 0).toBe(0);
    // And one answer cannot be used twice.
    const { landed } = await attacker.signInWithGitHub();
    expect(landed).toBe("/");
    expect((await attacker.request(planted)).headers.get("location")).toBe("/sign-in?error=expired");
    expect(await sessions()).toHaveLength(1);
  });

  test("a sign-in that GitHub or the person does not complete ends on the sign-in page, with a reason", async () => {
    fake.oauth.approves = false;
    const chrome = browser();
    expect((await chrome.signInWithGitHub()).landed).toBe("/sign-in?error=cancelled");
    fake.oauth.approves = true;

    // A wrong client secret: GitHub answers 200 with an error in the body.
    const wrong = new Browser(
      appWith({ providers: [githubSignIn({ clientId: fake.oauth.clientId, clientSecret: "not-the-secret", apiUrl: fake.url })] }),
    );
    expect((await wrong.signInWithGitHub()).landed).toBe("/sign-in?error=provider");
    // GitHub not answering.
    fake.failNext(/POST \/login\/oauth\/access_token/, 502);
    expect((await browser().signInWithGitHub()).landed).toBe("/sign-in?error=provider");
    fake.failNext(/GET \/user/, 500);
    expect((await browser().signInWithGitHub()).landed).toBe("/sign-in?error=provider");

    expect(await sessions()).toHaveLength(0);
    // The token of the attempt that got as far as having one was revoked all the same.
    expect(fake.userTokens.size).toBe(0);
  });

  test("the provider: PKCE is enforced, a code works once, and a revocation that fails does not undo a sign-in", async () => {
    const provider = githubSignIn({ clientId: fake.oauth.clientId, clientSecret: fake.oauth.clientSecret, apiUrl: fake.url });
    const begin = async (verifier: string) => {
      const url = provider.authorizeUrl({
        redirectUri: CALLBACK,
        state: "s",
        challenge: createHash("sha256").update(verifier).digest("base64url"),
      });
      const response = await fetch(url, { redirect: "manual" });
      return new URL(response.headers.get("location") as string).searchParams.get("code") as string;
    };
    const verifier = "v".repeat(43);
    const stolen = await begin(verifier);
    // Whoever intercepts the code cannot use it without the verifier.
    await expect(provider.identify({ code: stolen, verifier: "x".repeat(43), redirectUri: CALLBACK })).rejects.toBeInstanceOf(SignInError);
    // And the attempt spent it.
    await expect(provider.identify({ code: stolen, verifier, redirectUri: CALLBACK })).rejects.toThrow(/bad_verification_code/);

    const code = await begin(verifier);
    fake.failNext(/DELETE \/applications/, 500);
    expect(await provider.identify({ code, verifier, redirectUri: CALLBACK })).toEqual({
      provider: "github",
      id: "1001",
      login: "alice",
      name: "Alice Example",
      avatarUrl: "https://avatars.example/u/1001",
    });
    // An account that publishes an address.
    signedInAs({ email: "alice@example.com", name: null });
    expect(await provider.identify({ code: await begin(verifier), verifier, redirectUri: CALLBACK })).toMatchObject({
      email: "alice@example.com",
    });
    // A callback that is not one of the App's is refused by GitHub before anyone is sent anywhere.
    const elsewhere = await fetch(
      provider.authorizeUrl({ redirectUri: "http://evil.test/auth/github/callback", state: "s", challenge: "c" }),
      {
        redirect: "manual",
      },
    );
    expect(elsewhere.status).toBe(400);
  });

  test("where to return to is a path of this site and nothing else", async () => {
    expect(localPath("/repositories/12?tab=findings#top")).toBe("/repositories/12?tab=findings#top");
    for (const bad of [undefined, "", "https://evil.test/", "//evil.test/", "/\\evil.test", "javascript:alert(1)", "repositories", "/a\nb"])
      expect(localPath(bad)).toBe("/");
    expect((await browser().signInWithGitHub("//evil.test/path")).landed).toBe("/");
  });

  test("AUT2: a session ends when it is left idle, at its absolute end, and at sign-out", async () => {
    const hours = (count: number) => {
      now = new Date(now.getTime() + count * 3_600_000);
    };
    const chrome = browser();
    await chrome.signInWithGitHub();
    // In use every few hours, it lives on — until the week is over, whatever the activity.
    for (let elapsed = 0; elapsed < 160; elapsed += 10) {
      hours(10);
      expect((await chrome.request("/api/v1/session")).status).toBe(200);
    }
    hours(9);
    expect((await chrome.request("/api/v1/session")).status).toBe(401);
    expect(await sessions()).toHaveLength(0);

    // Left alone for more than the idle time.
    await chrome.signInWithGitHub();
    hours(11);
    expect((await chrome.request("/api/v1/session")).status).toBe(200);
    hours(13);
    expect((await chrome.request("/api/v1/session")).status).toBe(401);

    // Signed out: the cookie is taken back, and it would not work if it had been copied.
    await chrome.signInWithGitHub();
    const copied = chrome.cookies.get("lr_session") as string;
    const out = await chrome.own("/auth/sign-out", { method: "POST" });
    expect(out.status).toBe(204);
    expect(chrome.cookies.size).toBe(0);
    const thief = browser();
    thief.cookies.set("lr_session", copied);
    expect((await thief.request("/api/v1/session")).status).toBe(401);
    expect((await auditLog()).at(-1)).toBe('alice (github:1001) signout {"provider":"github"}');
    // Signing out twice is not an error, and is not logged twice.
    expect((await chrome.own("/auth/sign-out", { method: "POST" })).status).toBe(204);
    expect((await auditLog()).filter((line) => line.includes("signout"))).toHaveLength(1);

    // Lifetimes are settings; signing in clears away what has run out.
    const short = browser({ idleMs: 15 * 60_000, maxMs: 3_600_000 });
    await short.signInWithGitHub();
    await short.signInWithGitHub();
    expect(await sessions()).toHaveLength(2);
    now = new Date(now.getTime() + 16 * 60_000);
    expect((await short.request("/api/v1/session")).status).toBe(401);
    await short.signInWithGitHub();
    expect(await sessions()).toHaveLength(1);
    expect(((await (await short.request("/api/v1/session")).json()) as Json).session.idleMinutes).toBe(15);
  });

  test("AUT3: with a session, what changes something must come from the site's own pages", async () => {
    const chrome = browser();
    await chrome.signInWithGitHub();
    const runs = async () =>
      Number((await database.db.selectFrom("run").select(database.db.fn.countAll().as("n")).executeTakeFirstOrThrow()).n);
    const body = { kind: "incremental" };

    // A form or a script on another site: the browser sends the cookie along, and says where it is coming from.
    for (const headers of [
      { origin: "https://evil.test" },
      { origin: "null" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      // Says nothing at all: not a browser's request from this site's pages.
      {},
    ] as Array<Record<string, string>>) {
      const refused = await chrome.request("/api/v1/runs", { method: "POST", headers, body });
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as Json).error.message).toContain("did not come from the site's own pages");
      expect((await chrome.request("/auth/sign-out", { method: "POST", headers })).status).toBe(403);
    }
    expect(await runs()).toBe(0);
    expect(chrome.cookies.has("lr_session")).toBe(true);
    // Reading is not affected.
    expect((await chrome.request("/api/v1/status", { headers: { origin: "https://evil.test" } })).status).toBe(200);

    // The site's own page.
    const accepted = await chrome.own("/api/v1/runs", { method: "POST", body });
    expect(accepted.status).toBe(202);
    // AUT8: the run and the audit log name the person.
    expect(((await accepted.json()) as Json).requestedBy).toBe("alice (github:1001)");
    expect((await auditLog()).at(-1)).toStartWith("alice (github:1001) ");
    // A browser that sends no Origin on a same-origin request still marks it.
    expect((await chrome.request("/api/v1/runs", { method: "POST", headers: { "sec-fetch-site": "same-origin" }, body })).status).toBe(202);

    // A token is not something a browser attaches by itself: automation is not asked for an origin.
    const automation = new Browser(appWith());
    expect(
      (await automation.request("/api/v1/runs", { method: "POST", headers: { authorization: `Bearer ${API_TOKEN}` }, body })).status,
    ).toBe(202);
    // And a token that is sent wins over a cookie that happens to be there.
    const wrongToken = await chrome.request("/api/v1/status", { headers: { authorization: "Bearer not-a-token-at-all-0000" } });
    expect(wrongToken.status).toBe(401);

    // Signing in with a token is such a request too.
    const cross = await browser().request("/auth/token", {
      method: "POST",
      headers: { origin: "https://evil.test" },
      body: { token: API_TOKEN },
    });
    expect(cross.status).toBe(403);
  });

  test("behind a proxy the origin is the public address, and over HTTPS the cookies are bound to the host", async () => {
    const site = "https://lanterna.example.com";
    // The server itself is reached as http://10.0.0.5:8080 by the proxy.
    const chrome = new Browser(appWith({ publicUrl: site }), "http://10.0.0.5:8080");
    const start = await chrome.request("/auth/github/start");
    const authorize = new URL(start.headers.get("location") as string);
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${site}/auth/github/callback`);
    const github = await fetch(authorize, { redirect: "manual" });
    const back = new URL(github.headers.get("location") as string);
    expect((await chrome.request(`${back.pathname}${back.search}`)).headers.get("location")).toBe("/");
    expect([...chrome.cookies.keys()]).toEqual(["__Host-lr_session"]);
    expect(chrome.attributes.get("__Host-lr_session")).toContain("secure");

    const body = { kind: "incremental" };
    expect((await chrome.request("/api/v1/runs", { method: "POST", headers: { origin: site }, body })).status).toBe(202);
    expect((await chrome.request("/api/v1/runs", { method: "POST", headers: { origin: "http://10.0.0.5:8080" }, body })).status).toBe(403);
  });

  test("AUT7: an API token typed into the sign-in page opens a session of that token", async () => {
    const chrome = browser();
    const wrong = await chrome.own("/auth/token", { method: "POST", body: { token: "definitely-not-a-token" } });
    expect(wrong.status).toBe(401);
    expect((await chrome.own("/auth/token", { method: "POST", body: {} })).status).toBe(400);
    expect(chrome.cookies.size).toBe(0);

    expect((await chrome.own("/auth/token", { method: "POST", body: { token: API_TOKEN } })).status).toBe(204);
    expect(chrome.attributes.get("lr_session")).toContain("httponly");
    expect((await (await chrome.request("/api/v1/session")).json()) as Json).toMatchObject({
      subject: { kind: "token", id: "ops", login: "ops", groups: [] },
      provider: "token",
      permissions: Object.keys(PERMISSIONS),
    });
    expect(await auditLog()).toEqual(['ops signin {"provider":"token"}']);
    // The token itself is not what the browser holds, nor what the table holds.
    expect(chrome.cookies.get("lr_session")).not.toContain(API_TOKEN);
    expect(JSON.stringify(await sessions())).not.toContain(API_TOKEN);

    // A token with fewer permissions opens a session with as few.
    const reader = browser();
    await reader.own("/auth/token", { method: "POST", body: { token: LIMITED } });
    expect(((await (await reader.request("/api/v1/session")).json()) as Json).permissions).toEqual(["status:read", "runs:read"]);
    expect((await reader.request("/api/v1/status")).status).toBe(200);
    expect((await reader.request("/api/v1/repositories")).status).toBe(403);
    expect((await reader.own("/api/v1/runs", { method: "POST", body: { kind: "incremental" } })).status).toBe(403);

    // The same question over a bearer token: no session to describe.
    const direct = (await (await browser().request("/api/v1/session", { headers: { authorization: `Bearer ${LIMITED}` } })).json()) as Json;
    expect(direct).toMatchObject({ subject: { kind: "token", id: "reader" }, provider: "token", session: null });
    expect(direct.permissions).toEqual(["status:read", "runs:read"]);

    // A token taken out of the configuration, or replaced, takes its sessions with it.
    const cookie = chrome.cookies.get("lr_session") as string;
    const rotated = new Browser(appWith({}, [{ name: "ops", token: "another-token-0123456789" }]));
    rotated.cookies.set("lr_session", cookie);
    expect((await rotated.request("/api/v1/session")).status).toBe(401);
    expect((await sessions()).map((row) => row.subject_id)).toEqual(["reader"]);
  });

  test("every sign-in is counted by how it ended, and by nothing that says whose it was", async () => {
    const telemetry = createTelemetry({ metrics: true, role: "api", version: "0.0.0-test" });
    const counted = async () =>
      Object.fromEntries(
        parseMetrics(await telemetry.registry.render())
          .of("lr_signins_total")
          .map((sample) => [sample.labels.outcome, sample.value]),
      );
    const app = createApp({ db: database.db, log: silentLogger, telemetry, api: { tokens: TOKENS, signIn: settings() } });
    const chrome = new Browser(app);
    await chrome.own("/auth/token", { method: "POST", body: { token: "definitely-not-a-token" } });
    await chrome.own("/auth/token", { method: "POST", body: { token: API_TOKEN } });
    expect(await counted()).toEqual({ refused: 1, signed_in: 1 });
    // Through the provider: one who is let in, one who is not, one who says no, one whom GitHub
    // fails, and an answer to nothing that was asked.
    expect((await new Browser(app).signInWithGitHub()).landed).toBe("/");
    signedInAs({ id: 1004, login: "dave" });
    expect((await new Browser(app).signInWithGitHub()).landed).toBe("/sign-in?error=not_allowed");
    fake.oauth.approves = false;
    expect((await new Browser(app).signInWithGitHub()).landed).toBe("/sign-in?error=cancelled");
    fake.oauth.approves = true;
    fake.failNext(/GET \/user/, 500);
    expect((await new Browser(app).signInWithGitHub()).landed).toBe("/sign-in?error=provider");
    await new Browser(app).request("/auth/github/callback?code=x&state=y");
    expect(await counted()).toEqual({ refused: 2, signed_in: 2, cancelled: 1, failed: 1, expired: 1 });
    const page = await telemetry.registry.render();
    for (const name of ["alice", "dave", "ops", API_TOKEN]) expect(page).not.toContain(name);
    expect(parseMetrics(page).value("lr_http_requests_total", { route: "/auth/:provider/callback", method: "GET", class: "3xx" })).toBe(5);
  });

  test("HTTP6: every operation of signing in is in the OpenAPI document, and its answers match it", () => {
    const paths = openApiDocument().paths as Record<string, Record<string, Json>>;
    for (const operation of AUTH_OPERATIONS) {
      const described = paths[operation.path]?.[operation.method];
      expect(described?.summary).toBe(operation.summary);
      expect(described.tags).toEqual(["Session"]);
      // Reached without being signed in — except the question of who is.
      expect(described.security).toEqual(operation.public ? [] : undefined);
    }
    expect(paths["/auth/{provider}/start"]?.get.parameters.map((parameter: Json) => parameter.name)).toEqual(["provider", "returnTo"]);
    expect(Object.keys(paths["/api/v1/session"]?.get.responses)).toEqual(["200", "401"]);
  });
});
