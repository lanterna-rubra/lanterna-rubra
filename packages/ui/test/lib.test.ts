/** The parts of the web UI that need no browser: where an address leads, how things are worded, where a chart's marks go. */
import { describe, expect, test } from "bun:test";

import { ApiError, createClient, OPERATIONS, urlOf } from "../src/lib/api.ts";
import { daysApart, nearest, segments, trendGeometry } from "../src/lib/chart.ts";
import {
  annotationLabel,
  describeSelector,
  exemptionEnd,
  formatDay,
  formatDuration,
  formatScore,
  formatShare,
  median,
  plural,
  relativeTime,
} from "../src/lib/format.ts";
import { hrefOf, matchRoute, returnPath, type Route, sectionOf } from "../src/lib/routes.ts";

describe("addresses", () => {
  test("every page has an address, and the address leads back to the page", () => {
    const pages: Route[] = [
      { name: "overview" },
      { name: "group", dimension: "team", value: "payments & billing/eu" },
      { name: "repositories" },
      { name: "repository", id: 42 },
      { name: "recipes" },
      { name: "recipe", id: "acme/has-license" },
      { name: "recipe", id: "docs.readme-exists" },
      { name: "fix", repositoryId: 42, recipeId: "has-license" },
      { name: "fix", repositoryId: 42, recipeId: "docs.readme-exists" },
      { name: "findings" },
      { name: "exemptions" },
      { name: "runs" },
      { name: "run", id: 7 },
      { name: "sign-in" },
    ];
    for (const page of pages) expect(matchRoute(hrefOf(page))).toEqual(page);
    expect(hrefOf({ name: "group", dimension: "team", value: "a/b" })).toBe("/groups/team/a%2Fb");
  });

  test("what is not a page is said to be none, rather than guessed at", () => {
    for (const path of [
      "/nope",
      "/repositories/abc",
      "/repositories/0",
      "/repositories/1/extra",
      "/repositories/1/fixes/docs.readme.exists",
      "/repositories/1/fixes/.readme",
      "/runs/-3",
      "/groups/team",
      "/%E0%A4%A",
    ]) {
      expect([path, matchRoute(path).name]).toEqual([path, "not-found"]);
    }
    expect(matchRoute("/repositories/")).toEqual({ name: "repositories" });
  });

  test("a page belongs under one entry of the navigation", () => {
    expect(sectionOf({ name: "group", dimension: "team", value: "x" })).toBe("overview");
    expect(sectionOf({ name: "repository", id: 1 })).toBe("repositories");
    expect(sectionOf({ name: "run", id: 1 })).toBe("runs");
    expect(sectionOf({ name: "not-found" })).toBeUndefined();
  });

  test("after signing in one lands on a page of this site, never elsewhere", () => {
    expect(returnPath("/findings?severity=high")).toBe("/findings?severity=high");
    for (const hostile of [null, "", "https://evil.example", "//evil.example", "/\\evil.example", "findings", "/sign-in?returnTo=/x"]) {
      expect([hostile, returnPath(hostile)]).toEqual([hostile, "/"]);
    }
  });
});

describe("the API client", () => {
  test("an operation's address is built from its parameters and query", () => {
    expect(urlOf("repository", { params: { id: 5 } })).toBe("/api/v1/repositories/5");
    expect(urlOf("recipe", { params: { id: "acme/has license" } })).toBe("/api/v1/recipes/acme%2Fhas%20license");
    expect(
      urlOf("findings", { query: { state: "open", severity: "", limit: 50, cursor: undefined, attribute: ["team:a", "tier:1"] } }),
    ).toBe("/api/v1/findings?state=open&limit=50&attribute=team%3Aa&attribute=tier%3A1");
    expect(() => urlOf("repository")).toThrow('repository needs "id"');
  });

  test("answers, refusals and silence each come back as what they are", async () => {
    const seen: Array<{ url: string; method?: string; body?: unknown; credentials?: string }> = [];
    let unauthorized = 0;
    const answers: Record<string, Response> = {
      "/api/v1/runs/1": Response.json({ id: 1 }),
      "/api/v1/runs": Response.json({ error: { code: "forbidden", message: "Not permitted: scan:trigger" } }, { status: 403 }),
      "/api/v1/session": Response.json({ error: { code: "unauthorized", message: "Sign in" } }, { status: 401 }),
      "/auth/token": Response.json({ error: { code: "unauthorized", message: "No" } }, { status: 401 }),
      "/auth/sign-out": new Response(null, { status: 204 }),
      "/api/v1/status": new Response("<html>", { status: 502 }),
    };
    const client = createClient({
      fetch: async (url, init) => {
        seen.push({ url, method: init?.method, body: init?.body, credentials: init?.credentials });
        const answer = answers[url];
        if (!answer) throw new TypeError("network down");
        return answer;
      },
      onUnauthorized: () => unauthorized++,
    });
    expect(await client.call("run", { params: { id: 1 } })).toEqual({ id: 1 } as never);
    expect(await client.call("signOut")).toBeUndefined();
    const refused = (await client.call("startRun", { body: { kind: "full" } }).catch((error) => error)) as ApiError;
    expect([refused instanceof ApiError, refused.status, refused.code, refused.message]).toEqual([
      true,
      403,
      "forbidden",
      "Not permitted: scan:trigger",
    ]);
    expect(seen.at(-1)).toEqual({ url: "/api/v1/runs", method: "POST", body: '{"kind":"full"}', credentials: "same-origin" });
    expect(unauthorized).toBe(0);

    // A session that ended is noticed; a wrong token at the sign-in form is not a session ending.
    expect(((await client.call("session").catch((error) => error)) as ApiError).status).toBe(401);
    expect(unauthorized).toBe(1);
    expect(((await client.call("signInWithToken", { body: { token: "x" } }).catch((error) => error)) as ApiError).status).toBe(401);
    expect(unauthorized).toBe(1);

    // An answer that is not the API's own, and no answer at all.
    const proxy = (await client.call("status").catch((error) => error)) as ApiError;
    expect([proxy.status, proxy.message]).toEqual([502, "The server answered 502."]);
    const down = (await client.call("recipes").catch((error) => error)) as ApiError;
    expect([down.status, down.code]).toEqual([0, "unreachable"]);
  });

  test("Z7: nothing in the UI reaches the network except through this client", async () => {
    const src = new URL("../src/", import.meta.url).pathname;
    const reaching: string[] = [];
    for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: src })) {
      const text = await Bun.file(`${src}${file}`).text();
      const found = text.match(/\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|\bimport\(/g) ?? [];
      if (found.length > 0) reaching.push(`${file}: ${found.join(" ")}`);
    }
    expect(reaching).toEqual(["lib/api.ts: fetch("]);
  });

  test("every operation is a method and a path under the API or the sign-in routes", () => {
    for (const [name, operation] of Object.entries(OPERATIONS)) {
      expect([name, /^\/(api\/v1|auth)\//.test(operation.path), ["get", "post"].includes(operation.method)]).toEqual([name, true, true]);
    }
  });
});

describe("wording", () => {
  test("numbers", () => {
    expect([plural(1, "finding"), plural(0, "finding"), plural(1234, "repository", "repositories")]).toEqual([
      "1 finding",
      "0 findings",
      "1,234 repositories",
    ]);
    expect([formatScore(100), formatScore(54.545), formatScore(0), formatScore(null)]).toEqual(["100", "54.5", "0", "—"]);
    expect([formatShare(1), formatShare(0.7777), formatShare(0.8), formatShare(0), formatShare(null)]).toEqual([
      "100%",
      "77.8%",
      "80%",
      "0%",
      "—",
    ]);
    expect([median([]), median([5]), median([3, 1, 2]), median([4, 1, 3, 2])]).toEqual([null, 5, 2, 2.5]);
  });

  test("time", () => {
    expect([formatDay("2027-01-05"), formatDay("2027-01-05T10:00:00Z"), formatDay(null), formatDay("soon")]).toEqual([
      "5 Jan 2027",
      "5 Jan 2027",
      "—",
      "—",
    ]);
    const now = new Date("2027-01-10T12:00:00Z");
    expect(
      ["2027-01-10T11:59:40Z", "2027-01-10T11:30:00Z", "2027-01-10T09:00:00Z", "2027-01-07T12:00:00Z", "2027-01-12T12:00:00Z", null].map(
        (value) => relativeTime(value, now),
      ),
    ).toEqual(["just now", "30 minutes ago", "3 hours ago", "3 days ago", "in 2 days", "—"]);
    expect([0, 850, 12_400, 200_000, 180_000, 7_500_000, -1, null].map(formatDuration)).toEqual([
      "0 ms",
      "850 ms",
      "12 s",
      "3 min 20 s",
      "3 min",
      "2 h 5 min",
      "—",
      "—",
    ]);
  });

  test("what an exemption covers and when it ends", () => {
    expect(describeSelector(["github:acme/web", "github:acme/api"])).toBe("github:acme/web, github:acme/api");
    expect(describeSelector({})).toBe("Every repository");
    expect(describeSelector({ attributes: { tier: "1", team: ["a", "b"] }, exclude: [{ repo: "github:acme/x" }] })).toBe(
      "Repositories where tier is 1 and team is a or b, except github:acme/x",
    );
    const base = { expires: "2027-03-01", permanent: false };
    expect(exemptionEnd({ ...base, state: "active", daysLeft: 12 })).toBe("Ends 1 Mar 2027 (in 12 days)");
    expect(exemptionEnd({ ...base, state: "expiring", daysLeft: 0 })).toBe("Ends 1 Mar 2027 (today)");
    expect(exemptionEnd({ ...base, state: "expired", daysLeft: null })).toBe("Ended 1 Mar 2027");
    expect(exemptionEnd({ expires: null, permanent: true, state: "permanent", daysLeft: null })).toBe("No end date");
  });

  test("what changed in the control repo, including kinds this UI was not told of", () => {
    expect(annotationLabel({ kind: "policy_changed", subject: "baseline" })).toBe("Policy changed: baseline");
    expect(annotationLabel({ kind: "policies_introduced", subject: "" })).toBe("Policies introduced");
    expect(annotationLabel({ kind: "something_new", subject: "x" })).toBe("Something new: x");
  });
});

describe("charts", () => {
  const frame = { width: 440, height: 220, left: 40, right: 0, top: 20, bottom: 0 };

  test("a day without a value breaks the line; it is never bridged", () => {
    const geometry = trendGeometry(
      [
        { day: "2027-01-01", value: 0 },
        { day: "2027-01-02", value: 50 },
        // The 3rd has no snapshot at all, the 4th has one without a score.
        { day: "2027-01-04", value: null },
        { day: "2027-01-05", value: 100 },
      ],
      frame,
    );
    expect(geometry.plot).toEqual({ left: 40, right: 440, top: 20, bottom: 220 });
    expect(geometry.points.map((point) => [point.day, point.x, point.y])).toEqual([
      ["2027-01-01", 40, 220],
      ["2027-01-02", 140, 120],
      ["2027-01-05", 440, 20],
    ]);
    // One stretch of two days, and one day that stands alone and is drawn as a dot.
    expect(geometry.lines).toEqual(["M40 220 L140 120"]);
    expect(geometry.areas).toEqual(["M40 220 L140 120 L140 220 L40 220 Z"]);
    expect(geometry.lonely.map((point) => point.day)).toEqual(["2027-01-05"]);
    expect(geometry.ticks.map((tick) => [tick.value, tick.y])).toEqual([
      [0, 220],
      [25, 170],
      [50, 120],
      [75, 70],
      [100, 20],
    ]);
    expect(geometry.dayTicks[0]).toEqual({ day: "2027-01-01", x: 40 });
    expect(geometry.dayTicks.at(-1)).toEqual({ day: "2027-01-05", x: 440 });
  });

  test("consecutive days are one stretch even across a month's end, and one day is one dot", () => {
    expect(daysApart("2027-01-31", "2027-02-01")).toBe(1);
    const joined = trendGeometry(
      [
        { day: "2027-01-31", value: 10 },
        { day: "2027-02-01", value: 20 },
      ],
      frame,
    );
    expect([joined.lines.length, joined.lonely.length]).toEqual([1, 0]);
    const single = trendGeometry([{ day: "2027-02-01", value: 20 }], frame);
    expect([single.lines.length, single.lonely.length, single.dayTicks.length]).toEqual([0, 1, 1]);
    const empty = trendGeometry([], frame);
    expect([empty.points.length, empty.lines.length, empty.dayTicks.length]).toEqual([0, 0, 0]);
  });

  test("a pointer reads the nearest day", () => {
    const { points } = trendGeometry(
      [
        { day: "2027-01-01", value: 0 },
        { day: "2027-01-02", value: 50 },
        { day: "2027-01-05", value: 100 },
      ],
      frame,
    );
    expect([nearest(points, 0), nearest(points, 95), nearest(points, 300), nearest(points, 9999), nearest([], 10)]).toEqual([
      0, 1, 2, 2, -1,
    ]);
  });

  test("a whole is split by share, with a gap between neighbours and nothing drawn for nothing", () => {
    const parts = segments(
      [
        { key: "A", count: 6 },
        { key: "B", count: 0 },
        { key: "D", count: 3 },
        { key: "F", count: 1 },
      ],
      504,
    );
    expect(parts.map((part) => [part.key, part.x, part.width, part.labelled])).toEqual([
      ["A", 0, 300, true],
      ["D", 302, 150, true],
      ["F", 454, 50, true],
    ]);
    expect((parts.at(-1)?.x ?? 0) + (parts.at(-1)?.width ?? 0)).toBe(504);
    // A sliver has no room for a number; the legend beside the bar has it.
    expect(
      segments(
        [
          { key: "A", count: 99 },
          { key: "F", count: 1 },
        ],
        400,
      ).map((part) => part.labelled),
    ).toEqual([true, false]);
    expect(segments([{ key: "A", count: 0 }], 400)).toEqual([]);
  });
});
