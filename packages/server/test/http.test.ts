/**
 * How the server answers an address, whatever is asked of it: which addresses there are, who is
 * told so, and what a browser is given to keep. The runtime matches a request to a route; these
 * hold what is built on that.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { AccessPolicy } from "@lanterna-rubra/core";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { memoryLogger, silentLogger } from "../src/log.ts";
import { createApp } from "./app.ts";
import { API_TOKEN } from "./support.ts";

const TOKENS = [{ name: "ops", token: API_TOKEN }];
const known = { authorization: `Bearer ${API_TOKEN}` };

describe("the addresses of the server", () => {
  let database: TestDatabase;
  let app: ReturnType<typeof createApp>;

  const ask = async (path: string, init: RequestInit = {}) => {
    const response = await app.request(path, init);
    const text = await response.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: the text is what there is.
    }
    return { status: response.status, type: response.headers.get("content-type"), headers: response.headers, text, body };
  };

  beforeAll(async () => {
    database = await testDatabase();
    app = createApp({ db: database.db, log: silentLogger, api: { tokens: TOKENS } });
  });
  afterAll(async () => {
    await database.close();
  });

  test("an address that is none of the server's is said to be none, as JSON", async () => {
    for (const path of ["/", "/nothing", "/healthz/", "/healthz/more", "/internal/v1/token"]) {
      const answer = await ask(path);
      expect([path, answer.status, answer.type, answer.body.error.code]).toEqual([path, 404, "application/json", "not_found"]);
      expect(answer.body.error.message).toBe(`GET ${path} is not part of this API`);
    }
  });

  test("under the API, which addresses exist is told only to whoever is let in", async () => {
    for (const path of ["/api/v1", "/api/v1/", "/api/v1/nothing", "/api/v1/nothing/at/all", "/api/v1/recipes/x/y/z"]) {
      const stranger = await ask(path);
      expect([path, stranger.status, stranger.body.error.code]).toEqual([path, 401, "unauthorized"]);
      expect(stranger.headers.get("www-authenticate")).toBe('Bearer realm="lanterna-rubra"');
      const wrong = await ask(path, { headers: { authorization: "Bearer not-a-token-of-this-installation" } });
      expect([path, wrong.status]).toEqual([path, 401]);
      const let_in = await ask(path, { headers: known });
      expect([path, let_in.status, let_in.body.error.code]).toEqual([path, 404, "not_found"]);
    }
    // The description of the API is the one thing there that anyone may read.
    expect((await ask("/api/v1/openapi.json")).body.openapi).toBe("3.1.0");
  });

  test("a method that an address does not have is answered like an address that does not exist", async () => {
    for (const method of ["PUT", "DELETE", "PATCH", "POST"]) {
      expect([method, (await ask("/api/v1/status", { method })).status]).toEqual([method, 401]);
      const answer = await ask("/api/v1/status", { method, headers: known });
      expect([method, answer.status, answer.body.error.message]).toEqual([method, 404, `${method} /api/v1/status is not part of this API`]);
    }
    expect((await ask("/healthz", { method: "POST" })).status).toBe(404);
    expect((await ask("/auth/methods", { method: "POST" })).status).toBe(404);
  });

  test("HEAD is GET without the body, and no less guarded", async () => {
    const get = await ask("/api/v1/status", { headers: known });
    const head = await ask("/api/v1/status", { method: "HEAD", headers: known });
    expect([get.status, head.status, head.text, head.type]).toEqual([200, 200, "", "application/json"]);
    expect(get.text.length).toBeGreaterThan(2);
    expect((await ask("/api/v1/status", { method: "HEAD" })).status).toBe(401);
    expect((await ask("/healthz", { method: "HEAD" })).status).toBe(200);
  });

  test("what is written in an address is read as it was meant, and what cannot be read is no such address", async () => {
    // A parameter that is not what its operation takes; the answer names the address as it was sent.
    const spaced = await ask("/api/v1/recipes/no%20such%20recipe", { headers: known });
    expect([spaced.status, spaced.body.error.message]).toEqual([404, "/api/v1/recipes/no%20such%20recipe does not exist"]);
    // A parameter that must be a number, and is not.
    const worded = await ask("/api/v1/repositories/seven", { headers: known });
    expect([worded.status, worded.body.error.message]).toEqual([404, "/api/v1/repositories/seven does not exist"]);
    // An encoding that is none, and an address with a slash too many: no such address, and no failure of the server.
    for (const path of ["/api/v1/recipes/%zz", "/api/v1//status", "/api/v1/recipes/%2F..%2F"]) {
      expect([path, (await ask(path, { headers: known })).status]).toEqual([path, 404]);
    }
    // A query parameter sent once is a text, and sent twice a list: both forms of one filter.
    const once = await ask("/api/v1/repositories?attribute=visibility:private", { headers: known });
    const twice = await ask("/api/v1/repositories?attribute=visibility:private&attribute=name:api", { headers: known });
    expect([once.status, twice.status]).toEqual([200, 200]);
    expect((await ask("/api/v1/repositories?limit=many", { headers: known })).status).toBe(400);
  });

  test("a body that is not JSON, or not what the operation takes, is refused and says why", async () => {
    const post = (body: string) =>
      ask("/api/v1/tokens", { method: "POST", headers: { ...known, "content-type": "application/json" }, body });
    expect((await post("{not json")).body.error).toMatchObject({ code: "invalid_request", message: "The body is not valid JSON" });
    const shaped = await post(JSON.stringify({ name: "" }));
    expect([shaped.status, shaped.body.error.code]).toEqual([400, "invalid_request"]);
    expect(shaped.body.error.details.length).toBeGreaterThan(0);
  });

  test("what goes wrong inside the server is answered without saying what, and written to the log", async () => {
    const { log, lines } = memoryLogger();
    const broken: AccessPolicy = {
      can() {
        throw new Error("the directory at 10.0.0.7 did not answer");
      },
    };
    const failing = createApp({ db: database.db, log, api: { tokens: TOKENS, policy: broken } });
    const response = await failing.request("/api/v1/status", { headers: known });
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect([response.status, body.error.code, body.error.message]).toEqual([500, "internal", "The server could not answer this request"]);
    expect(JSON.stringify(body)).not.toContain("10.0.0.7");
    expect(lines.filter((line) => line.level === "error")).toMatchObject([
      { message: "request failed", method: "GET", path: "/api/v1/status", error: "the directory at 10.0.0.7 did not answer" },
    ]);
  });

  test("over HTTPS, a session's cookie is bound to the host, and is taken back the way it was given", async () => {
    const site = "https://lr.example";
    const secure = createApp({ db: database.db, log: silentLogger, api: { tokens: TOKENS, signIn: { publicUrl: site } } });
    const own = { origin: site, "content-type": "application/json" };
    const opened = await secure.request(`${site}/auth/token`, { method: "POST", headers: own, body: JSON.stringify({ token: API_TOKEN }) });
    expect(opened.status).toBe(204);
    const [given, ...others] = opened.headers.getSetCookie();
    expect(others).toEqual([]);
    const value = /^__Host-lr_session=([A-Za-z0-9_-]{43});/.exec(given as string)?.[1] as string;
    expect(value).toBeDefined();
    const attributes = (line: string) =>
      line
        .split(";")
        .slice(1)
        .map((part) => part.trim().toLowerCase())
        .sort();
    expect(attributes(given as string)).toEqual(["httponly", `max-age=${7 * 24 * 3600}`, "path=/", "samesite=lax", "secure"]);

    const cookie = `__Host-lr_session=${value}`;
    expect((await secure.request(`${site}/api/v1/session`, { headers: { cookie } })).status).toBe(200);
    // From another site's page, the cookie alone changes nothing.
    const foreign = await secure.request(`${site}/auth/sign-out`, {
      method: "POST",
      headers: { cookie, origin: "https://elsewhere.example" },
    });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.getSetCookie()).toEqual([]);

    const closed = await secure.request(`${site}/auth/sign-out`, { method: "POST", headers: { cookie, origin: site } });
    expect(closed.status).toBe(204);
    const [taken, ...more] = closed.headers.getSetCookie();
    expect(more).toEqual([]);
    expect((taken as string).split(";")[0]).toBe("__Host-lr_session=");
    // A browser drops a `__Host-` cookie only if what takes it back is as it was set: Secure, and the whole site.
    expect(attributes(taken as string)).toEqual(["httponly", "max-age=0", "path=/", "samesite=lax", "secure"]);
    expect((await secure.request(`${site}/api/v1/session`, { headers: { cookie } })).status).toBe(401);
  });
});
