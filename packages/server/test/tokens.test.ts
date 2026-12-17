/**
 * API tokens that people make (M2 AUT6, AUT8, HTTP6, S14): shown once, kept as a hash, limited
 * to the permissions they were given, good until they run out or are revoked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import type { AccessPolicy } from "@lanterna-rubra/core";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { type ApiToken, createApp } from "../src/api/app.ts";
import { silentLogger } from "../src/log.ts";
import { API_TOKEN } from "./support.ts";

// Responses are checked by the assertions, not by the compiler.
type Json = any;

const SITE = "http://lr.test";
const LIMITED = "limited-token-0123456789";
const TOKENS: ApiToken[] = [
  { name: "ops", token: API_TOKEN },
  { name: "reader", token: LIMITED, permissions: ["status:read", "runs:read", "tokens:manage"] },
];

describe("API tokens made by people", () => {
  let database: TestDatabase;
  let app: ReturnType<typeof createApp>;

  const call = async (path: string, token: string, init: { method?: string; body?: unknown } = {}) => {
    const response = await app.request(`${SITE}/api/v1${path}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => null)) as Json };
  };
  const make = (body: Record<string, unknown>, by = API_TOKEN) => call("/tokens", by, { method: "POST", body });

  beforeAll(async () => {
    database = await testDatabase();
    app = createApp({ db: database.db, log: silentLogger, api: { tokens: TOKENS } });
  });
  afterAll(async () => {
    await database.close();
  });
  beforeEach(async () => {
    await database.db.deleteFrom("api_token").execute();
    await database.db.deleteFrom("session").execute();
    await database.db.deleteFrom("audit_log").execute();
  });

  test("AUT6: a token is shown once, kept as a hash, and does what it was given and nothing else", async () => {
    const created = await make({ name: "dashboard", permissions: ["runs:read", "status:read", "status:read"], expiresInDays: 30 });
    expect(created.status).toBe(201);
    const token = created.body.token as string;
    expect(token).toMatch(/^lr_[A-Za-z0-9_-]{43}$/);
    expect(created.body).toMatchObject({
      name: "dashboard",
      hint: token.slice(-4),
      permissions: ["runs:read", "status:read"],
      state: "active",
      createdBy: "ops",
      lastUsedAt: null,
      revokedAt: null,
    });
    expect(Date.parse(created.body.expiresAt) - Date.parse(created.body.createdAt)).toBe(30 * 86_400_000);

    // What the database holds is of no use to whoever reads it.
    const [row] = await database.db.selectFrom("api_token").selectAll().execute();
    expect(row?.token_hash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(token);
    // And no later answer has the token.
    const listed = await call("/tokens", API_TOKEN);
    expect(listed.body.items).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toContain(token);
    expect(listed.body.items[0].token).toBeUndefined();

    expect((await call("/status", token)).status).toBe(200);
    expect((await call("/runs", token)).status).toBe(200);
    expect((await call("/repositories", token)).status).toBe(403);
    expect((await call("/runs", token, { method: "POST", body: {} })).status).toBe(403);
    expect((await call("/tokens", token)).status).toBe(403);
    // Who it is, to itself and to the audit log.
    const who = await call("/session", token);
    expect(who.body.subject).toMatchObject({ kind: "token", id: `token:${created.body.id}`, name: "dashboard" });
    expect(who.body.permissions).toEqual(["status:read", "runs:read"]);
    expect((await call("/tokens", API_TOKEN)).body.items[0].lastUsedAt).not.toBeNull();
  });

  test("AUT6: a run asked for by a token carries the token's name", async () => {
    const created = await make({ name: "nightly-extra", permissions: ["scan:trigger", "runs:read"], expiresInDays: 7 });
    const run = await call("/runs", created.body.token, { method: "POST", body: {} });
    expect(run.status).toBe(202);
    expect(run.body.requestedBy).toBe(`nightly-extra (token:${created.body.id})`);
  });

  test("AUT6: nobody hands out what they do not have, what does not exist, or the making of tokens", async () => {
    const more = await make({ name: "more", permissions: ["status:read", "audit:read"], expiresInDays: 1 }, LIMITED);
    expect(more.status).toBe(400);
    expect(more.body.error.details).toEqual([{ path: "permissions", message: 'You do not have "audit:read" to give' }]);
    const own = await make({ name: "own", permissions: ["status:read"], expiresInDays: 1 }, LIMITED);
    expect(own.status).toBe(201);

    const unknown = await make({ name: "x", permissions: ["everything"], expiresInDays: 1 });
    expect(unknown.body.error.details).toEqual([{ path: "permissions", message: '"everything" is not a permission' }]);
    const maker = await make({ name: "x", permissions: ["tokens:manage"], expiresInDays: 1 });
    expect(maker.body.error.details).toEqual([{ path: "permissions", message: "A token cannot manage tokens" }]);

    for (const bad of [
      { permissions: ["status:read"], expiresInDays: 1 },
      { name: "  ", permissions: ["status:read"], expiresInDays: 1 },
      { name: "x", permissions: [], expiresInDays: 1 },
      { name: "x", permissions: ["status:read"] },
      { name: "x", permissions: ["status:read"], expiresInDays: 0 },
      { name: "x", permissions: ["status:read"], expiresInDays: 367 },
    ]) {
      expect([bad, (await make(bad)).status]).toEqual([bad, 400]);
    }
    expect(await database.db.selectFrom("api_token").select("name").execute()).toEqual([{ name: "own" }]);
  });

  test("AUT6: what the installation's own policy denies its maker, a token cannot be given", async () => {
    const noScans: AccessPolicy = { can: (_subject, action) => action !== "scan:trigger" };
    const strict = createApp({ db: database.db, log: silentLogger, api: { tokens: TOKENS, policy: noScans } });
    const response = await strict.request(`${SITE}/api/v1/tokens`, {
      method: "POST",
      headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "x", permissions: ["scan:trigger"], expiresInDays: 1 }),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as Json).error.details[0].message).toBe('You do not have "scan:trigger" to give');
  });

  test("AUT6: a revoked token is not known from the next request on, and one that ran out neither", async () => {
    const first = await make({ name: "first", permissions: ["status:read"], expiresInDays: 1 });
    const second = await make({ name: "second", permissions: ["status:read"], expiresInDays: 1 });
    expect((await call("/status", first.body.token)).status).toBe(200);

    const revoked = await call(`/tokens/${first.body.id}/revoke`, API_TOKEN, { method: "POST" });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({ id: first.body.id, state: "revoked", revokedBy: "ops" });
    expect((await call("/status", first.body.token)).status).toBe(401);
    expect((await call("/status", second.body.token)).status).toBe(200);
    // Revoking again changes nothing, and says what is so.
    const again = await call(`/tokens/${first.body.id}/revoke`, LIMITED, { method: "POST" });
    expect(again.body).toMatchObject({ state: "revoked", revokedBy: "ops", revokedAt: revoked.body.revokedAt });
    expect((await call("/tokens/999999/revoke", API_TOKEN, { method: "POST" })).status).toBe(404);

    await database.db
      .updateTable("api_token")
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where("id", "=", second.body.id)
      .execute();
    expect((await call("/status", second.body.token)).status).toBe(401);
    const listed = (await call("/tokens", API_TOKEN)).body.items as Array<{ name: string; state: string }>;
    expect(listed.map((item) => `${item.name} ${item.state}`)).toEqual(["second expired", "first revoked"]);
  });

  test("AUT6, HTTP6: a token made here opens a session on the sign-in page, which ends when the token does", async () => {
    const created = await make({ name: "laptop", permissions: ["status:read", "runs:read"], expiresInDays: 1 });
    const signIn = (token: string) =>
      app.request(`${SITE}/auth/token`, {
        method: "POST",
        headers: { origin: SITE, "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
    const opened = await signIn(created.body.token);
    expect(opened.status).toBe(204);
    const cookie = (opened.headers.getSetCookie()[0] as string).split(";")[0] as string;
    const asSession = (path: string, method = "GET") => app.request(`${SITE}/api/v1${path}`, { method, headers: { cookie, origin: SITE } });

    const who = (await (await asSession("/session")).json()) as Json;
    expect(who.subject).toMatchObject({ kind: "token", id: `token:${created.body.id}`, login: "laptop", name: "laptop" });
    expect(who.permissions).toEqual(["status:read", "runs:read"]);
    expect((await asSession("/runs")).status).toBe(200);
    expect((await asSession("/repositories")).status).toBe(403);
    expect((await asSession("/tokens")).status).toBe(403);
    const entries = await database.db.selectFrom("audit_log").select(["actor", "action"]).orderBy("id").execute();
    expect(entries.at(-1)).toEqual({ actor: `laptop (token:${created.body.id})`, action: "signin" });

    await call(`/tokens/${created.body.id}/revoke`, API_TOKEN, { method: "POST" });
    expect((await asSession("/runs")).status).toBe(401);
    expect(await database.db.selectFrom("session").select("id_hash").execute()).toEqual([]);
    // And it opens no new one.
    expect((await signIn(created.body.token)).status).toBe(401);
  });

  test("AUT6: a token of the right shape that was never made is not known, and costs one look", async () => {
    expect((await call("/status", `lr_${"A".repeat(43)}`)).status).toBe(401);
    expect((await call("/status", "lr_")).status).toBe(401);
  });

  test("AUT8, Z13: making and revoking are in the audit log, under who did them — and never the token", async () => {
    const created = await make({ name: "audited", permissions: ["status:read"], expiresInDays: 2 });
    await call(`/tokens/${created.body.id}/revoke`, LIMITED, { method: "POST" });
    await call(`/tokens/${created.body.id}/revoke`, LIMITED, { method: "POST" });
    const entries = await database.db.selectFrom("audit_log").selectAll().orderBy("id").execute();
    expect(entries.map((entry) => [entry.actor, entry.action, entry.resource_type, entry.resource_id])).toEqual([
      ["ops", "token.created", "token", String(created.body.id)],
      ["reader", "token.revoked", "token", String(created.body.id)],
    ]);
    expect(entries[0]?.detail).toEqual({ name: "audited", permissions: ["status:read"], expiresAt: created.body.expiresAt });
    expect(JSON.stringify(entries)).not.toContain(created.body.token);
  });
});
