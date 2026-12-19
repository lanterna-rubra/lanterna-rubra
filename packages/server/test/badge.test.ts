/**
 * The score badge (M2 HTTP8, S15): off unless switched on; then served without sign-in at an
 * address that cannot be guessed, one per repository.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { createApp } from "../src/api/app.ts";
import { badgeSvg } from "../src/api/badge.ts";
import { silentLogger } from "../src/log.ts";
import { readSettings } from "../src/settings.ts";
import { API_TOKEN } from "./support.ts";

// Responses are checked by the assertions, not by the compiler.
type Json = any;

const SITE = "http://lr.test";

describe("the score badge", () => {
  let database: TestDatabase;
  let on: ReturnType<typeof createApp>;
  let off: ReturnType<typeof createApp>;
  const ids: Record<string, number> = {};

  const asked = async (app: ReturnType<typeof createApp>, id: number) => {
    const response = await app.request(`${SITE}/api/v1/repositories/${id}/badge`, { headers: { authorization: `Bearer ${API_TOKEN}` } });
    return { status: response.status, body: (await response.json()) as Json };
  };

  beforeAll(async () => {
    database = await testDatabase();
    const { db } = database;
    await db.insertInto("connection").values({ id: "acme", provider: "github", organization: "acme" }).execute();
    for (const [name, score] of [
      ["good", { score: 91.6, grade: "A" }],
      ["poor", { score: 38, grade: "F" }],
      ["unscored", { score: null, grade: null }],
      ["new", undefined],
      ["gone", { score: 70, grade: "C" }],
    ] as const) {
      const row = await db
        .insertInto("repository")
        .values({
          connection_id: "acme",
          provider_id: name,
          name,
          full_name: `acme/${name}`,
          url: `https://github.example/acme/${name}`,
          visibility: "private",
          archived: false,
          disabled: false,
          empty: false,
          fork: false,
          topics: "[]",
          languages: "[]",
          attributes: "{}",
          settings: "{}",
          settings_hash: "",
          descriptor_hash: "",
          in_scope: true,
          last_seen_at: new Date(),
          deleted_at: name === "gone" ? new Date() : null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[name] = row.id;
      if (score)
        await db
          .insertInto("repository_score")
          .values({ repository_id: row.id, ...score, computed_at: new Date() })
          .execute();
    }
    on = createApp({ db, log: silentLogger, api: { tokens: [{ name: "ops", token: API_TOKEN }], badges: true } });
    off = createApp({ db, log: silentLogger, api: { tokens: [{ name: "ops", token: API_TOKEN }] } });
  });
  afterAll(async () => {
    await database.close();
  });

  test("S15: every repository has a key of its own that cannot be guessed", async () => {
    const keys = (await database.db.selectFrom("repository").select("badge_key").execute()).map((row) => row.badge_key);
    expect(new Set(keys).size).toBe(5);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{32}$/);
  });

  test("HTTP8: switched on, the badge is served to anyone who has the address, and says the grade and the score", async () => {
    const where = await asked(on, ids.good as number);
    expect(where.status).toBe(200);
    expect(where.body.enabled).toBe(true);
    expect(where.body.path).toMatch(/^\/badges\/[0-9a-f]{32}\.svg$/);
    // The address says nothing about which repository it is of.
    expect(where.body.path).not.toContain("good");

    // No token, no cookie.
    const response = await on.request(`${SITE}${where.body.path}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("set-cookie")).toBeNull();
    const svg = await response.text();
    expect(svg).toContain('aria-label="standards: grade A, 92 of 100"');
    expect(svg).toContain(">A · 92</text>");
    // And nothing of the repository itself.
    expect(svg).not.toContain("acme");

    const poor = await (await on.request(`${SITE}${(await asked(on, ids.poor as number)).body.path}`)).text();
    expect(poor).toContain(">F · 38</text>");
    expect(poor).not.toBe(svg);
  });

  test("HTTP8: a repository without a score says so, rather than showing a grade it does not have", async () => {
    for (const name of ["unscored", "new"]) {
      const response = await on.request(`${SITE}${(await asked(on, ids[name] as number)).body.path}`);
      expect([name, response.status]).toEqual([name, 200]);
      expect(await response.text()).toContain('aria-label="standards: not scored"');
    }
  });

  test("S15: a key nobody was given finds nothing — nor one of a repository that is gone, nor anything that is not a key", async () => {
    const gone = (await asked(on, ids.gone as number)).body.path as string;
    for (const path of [
      `/badges/${"0".repeat(32)}.svg`,
      gone,
      `/badges/${ids.good}.svg`,
      "/badges/good.svg",
      `/badges/${"0".repeat(32)}`,
      `/badges/${"A".repeat(32)}.svg`,
      "/badges/",
    ]) {
      const response = await on.request(`${SITE}${path}`);
      expect([path, response.status, response.headers.get("content-type")]).toEqual([path, 404, "application/json"]);
    }
  });

  test("S15: switched off — as it is unless asked for — no address is given out and none answers", async () => {
    const good = (await asked(on, ids.good as number)).body.path as string;
    expect((await off.request(`${SITE}${good}`)).status).toBe(404);
    expect((await asked(off, ids.good as number)).body).toEqual({ enabled: false, path: null });
    expect((await asked(off, 999_999)).status).toBe(404);

    const env = { LR_DATABASE_URL: "postgres://u:p@localhost/db", LR_API_TOKENS: "ops:0123456789abcdef0123" };
    expect(readSettings("api", env).badges).toBe(false);
    expect(readSettings("api", { ...env, LR_BADGES: "true" }).badges).toBe(true);
    expect(() => readSettings("api", { ...env, LR_BADGES: "yes" })).toThrow(/LR_BADGES/);
  });

  test("HTTP8: where the badge is, is told only to who may see the repository's score", async () => {
    const reader = createApp({
      db: database.db,
      log: silentLogger,
      api: { tokens: [{ name: "status", token: API_TOKEN, permissions: ["status:read"] }], badges: true },
    });
    expect((await asked(reader, ids.good as number)).status).toBe(403);
    expect((await on.request(`${SITE}/api/v1/repositories/${ids.good}/badge`)).status).toBe(401);
  });

  test("HTTP8: the picture is made of a grade and a number and nothing else", () => {
    for (const grade of ["A", "B", "C", "D", "F"]) {
      const svg = badgeSvg({ grade, score: 77.5 });
      expect(svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg" width="');
      expect(svg).toContain(`>${grade} · 78</text>`);
    }
    // A grade this server never gives is not drawn as one.
    expect(badgeSvg({ grade: '"><script>', score: 50 })).toContain("not scored");
    expect(badgeSvg({ grade: '"><script>', score: 50 })).not.toContain("script");
    expect(badgeSvg({ grade: "A", score: null })).toContain("not scored");
  });
});
