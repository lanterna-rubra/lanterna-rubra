/**
 * Who reaches the installation, for how long, and whether badges are served follow the control
 * repo's `access`: from the run that reads a change, with no process restarted — and never from
 * a preview, an invalid file, or a version that no run read.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { parseConfiguration } from "@lanterna-rubra/declarative";
import { githubSignIn } from "@lanterna-rubra/provider-github";

import { type Access, accessOf, followAccess, type StartedAccess } from "../src/api/access.ts";
import { updateControlRepo } from "../src/testing.ts";
import { createApp } from "./app.ts";
import { cleanup, config, type Json, TOKEN, type World, world } from "./world.ts";

afterEach(cleanup);

const SITE = "http://lr.test";
const file = (access = "") => `${config({ mode: "read-write" })}${access}`;

async function git(root: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(
    ["git", "-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: root } },
  );
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

/** A browser: the cookies it keeps, and the way through GitHub's page and back. */
class Browser {
  private readonly cookies = new Map<string, string>();
  constructor(
    private readonly app: ReturnType<typeof createApp>,
    private readonly w: World,
  ) {}

  async request(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    const headers: Record<string, string> = { origin: SITE };
    if (this.cookies.size > 0) headers.cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    if (init.body !== undefined) headers["content-type"] = "application/json";
    const response = await this.app.request(path.startsWith("http") ? path : `${SITE}${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const name = pair.slice(0, pair.indexOf("=")).trim();
      const value = pair.slice(pair.indexOf("=") + 1);
      if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  /** Sign in through GitHub as that login. Where the browser lands: `/`, or the sign-in page with a reason. */
  async signIn(login: string, id: number): Promise<string> {
    this.w.fake.oauth.user = { id, login, name: login, email: null };
    const start = await this.request("/auth/github/start");
    const github = await fetch(start.headers.get("location") as string, { redirect: "manual" });
    const callback = await this.request(github.headers.get("location") as string);
    return callback.headers.get("location") as string;
  }

  async session(): Promise<{ status: number; body: Json }> {
    const response = await this.request("/api/v1/session");
    return { status: response.status, body: await response.json() };
  }
}

/** An installation and its API as a deployment wires it: the API follows the configuration that runs store. */
async function served(options: { access?: string; started?: StartedAccess; holdMs?: number; clock?: () => number } = {}) {
  const w = await world({ config: file(options.access) });
  w.fake.members = ["alice"];
  w.fake.oauth.callbackUrls = [`${SITE}/auth/github/callback`];
  let now = new Date("2027-03-01T08:00:00Z");
  const access = followAccess(w.installation.db, options.started ?? {}, {
    holdMs: options.holdMs ?? 0,
    ...(options.clock ? { now: options.clock } : {}),
  });
  const app = createApp({
    db: w.installation.db,
    log: w.installation.log,
    api: {
      tokens: [{ name: "omar", token: TOKEN }],
      signIn: {
        providers: [githubSignIn({ clientId: w.fake.oauth.clientId, clientSecret: w.fake.oauth.clientSecret, apiUrl: w.fake.url })],
        publicUrl: SITE,
        now: () => now,
        access,
      },
      badges: async () => (await access()).badges,
    },
  });
  const write = (text: string) => updateControlRepo(w.control, { "lanterna-rubra.yml": file(text) });
  const audited = async () =>
    (
      await w.installation.db
        .selectFrom("audit_log")
        .select(["actor", "action", "detail"])
        .where("action", "=", "access.changed")
        .orderBy("id")
        .execute()
    ).map((row) => ({ actor: row.actor, to: (row.detail as Json).to, from: (row.detail as Json).from }));
  return {
    w,
    app,
    access,
    write,
    audited,
    browser: () => new Browser(app, w),
    pass: (minutes: number) => {
      now = new Date(now.getTime() + minutes * 60_000);
    },
  };
}

const ALLOWED = "/";
const REFUSED = "/sign-in?error=not_allowed";

describe("who may sign in follows the control repo", () => {
  test("a login is let in from the run that reads it, and kept out from the run that reads it gone; nothing is restarted", async () => {
    const s = await served();
    // Before any run nothing is known but the defaults: a token opens the API, and nobody is a member of anything yet.
    expect(await s.access()).toEqual(accessOf(undefined));
    expect((await s.browser().request("/auth/token", { method: "POST", body: { token: TOKEN } })).status).toBe(204);
    expect(await s.browser().signIn("alice", 1)).toBe(REFUSED);

    await s.w.night("full");
    expect(await s.browser().signIn("alice", 1)).toBe(ALLOWED);
    expect(await s.browser().signIn("dave", 4)).toBe(REFUSED);
    expect(await s.audited()).toEqual([]);

    // Named in the control repo: let in once a run has read it, and not before.
    await s.write("access:\n  signIn:\n    users: [Dave]\n");
    expect(await s.browser().signIn("dave", 4)).toBe(REFUSED);
    await s.w.night();
    expect(await s.browser().signIn("dave", 4)).toBe(ALLOWED);

    // Members no longer: only who is named.
    const alice = s.browser();
    expect(await alice.signIn("alice", 1)).toBe(ALLOWED);
    await s.write("access:\n  signIn:\n    organizationMembers: false\n    users: [Dave]\n");
    await s.w.night();
    expect(await s.browser().signIn("alice", 1)).toBe(REFUSED);
    expect(await s.browser().signIn("dave", 4)).toBe(ALLOWED);
    // Who may sign in is decided at sign-in: the session she had lasts to its end.
    expect((await alice.session()).status).toBe(200);

    // A file that is not valid replaces nothing: the run fails in its first stage, and access stays as it was.
    await s.write("access:\n  signIn:\n    organizationMembers: true\n    users: [not a login]\n");
    const failed = await s.w.installation.run("incremental");
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/access\.signIn\.users\[0\]/);
    expect(await s.browser().signIn("alice", 1)).toBe(REFUSED);
    expect(await s.browser().signIn("dave", 4)).toBe(ALLOWED);

    // Taken out again: refused at the next sign-in.
    await s.write("");
    await s.w.night();
    expect(await s.browser().signIn("dave", 4)).toBe(REFUSED);
    expect(await s.browser().signIn("alice", 1)).toBe(ALLOWED);

    // A run that reads the same file leaves no entry; each change left one, with what it was and what it became.
    await s.w.night();
    expect(await s.audited()).toEqual([
      { actor: "control repo", from: { signIn: {}, session: {} }, to: { signIn: { users: ["Dave"] }, session: {} } },
      {
        actor: "control repo",
        from: { signIn: { users: ["Dave"] }, session: {} },
        to: { signIn: { organizationMembers: false, users: ["Dave"] }, session: {} },
      },
      {
        actor: "control repo",
        from: { signIn: { organizationMembers: false, users: ["Dave"] }, session: {} },
        to: { signIn: {}, session: {} },
      },
    ]);
  }, 180_000);

  test("a control repo that is put back as it was is read as it was, though its version is an older one", async () => {
    const s = await served({ access: "access:\n  signIn:\n    users: [dave]\n" });
    await s.w.night("full");
    expect(await s.browser().signIn("dave", 4)).toBe(ALLOWED);
    await s.write("");
    await s.w.night();
    expect(await s.browser().signIn("dave", 4)).toBe(REFUSED);
    // The same content as the first version: no new version is built, and the first is what holds again.
    await s.write("access:\n  signIn:\n    users: [dave]\n");
    const versions = async () =>
      Number(
        (
          await s.w.installation.db
            .selectFrom("catalog_version")
            .select((eb) => eb.fn.countAll().as("n"))
            .executeTakeFirstOrThrow()
        ).n,
      );
    const before = await versions();
    await s.w.night();
    expect(await versions()).toBe(before);
    expect(await s.browser().signIn("dave", 4)).toBe(ALLOWED);
    await s.write("");
    await s.w.night();
    expect(await s.browser().signIn("dave", 4)).toBe(REFUSED);
    expect((await s.audited()).map((entry) => entry.to.signIn)).toEqual([{ users: ["dave"] }, {}, { users: ["dave"] }, {}]);
  }, 180_000);

  test("a preview of a branch lets nobody in and serves no badge: it is of a file that nobody merged", async () => {
    const s = await served();
    await git(s.w.control, "init", "-q", "-b", "main");
    await git(s.w.control, "add", "-A");
    await git(s.w.control, "commit", "-q", "-m", "The catalog");
    await git(s.w.control, "checkout", "-q", "-b", "try");
    await s.write("access:\n  signIn:\n    users: [dave]\n  badges: true\n");
    await git(s.w.control, "add", "-A");
    await git(s.w.control, "commit", "-q", "-m", "Let myself in");
    await git(s.w.control, "checkout", "-q", "main");
    await s.w.night("full");
    const id = await s.w.repositoryId("api");

    const begun = await s.w.api("/previews", { body: { recipeId: "ignores-env", ref: "try" } });
    expect(begun.status).toBe(202);
    await s.w.settle();
    expect((await s.w.api(`/previews/${begun.body.id}`)).body.status).toBe("completed");

    expect(await s.browser().signIn("dave", 4)).toBe(REFUSED);
    expect(await s.access()).toEqual(accessOf(undefined));
    expect(await s.audited()).toEqual([]);
    // Asked of the API that follows the file, with a token: the branch's `badges: true` is not what holds.
    const here = await s.app.request(`${SITE}/api/v1/repositories/${id}/badge`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(await here.json()).toEqual({ enabled: false, path: null });
  }, 180_000);
});

describe("sessions and badges follow the control repo", () => {
  test("the idle time holds from the next request, the longest a session lasts from the next sign-in", async () => {
    const s = await served({ access: "access:\n  session:\n    idleMinutes: 30\n    maxHours: 2\n" });
    await s.w.night("full");
    const first = s.browser();
    expect(await first.signIn("alice", 1)).toBe(ALLOWED);
    expect((await first.session()).body.session.idleMinutes).toBe(30);
    s.pass(20);
    expect((await first.session()).status).toBe(200);

    // A shorter idle time, read by a run: the session that was fine at twenty minutes is over at eleven more.
    await s.write("access:\n  session:\n    idleMinutes: 10\n    maxHours: 8\n");
    await s.w.night();
    const second = s.browser();
    expect(await second.signIn("alice", 1)).toBe(ALLOWED);
    s.pass(11);
    expect((await first.session()).status).toBe(401);
    expect((await second.session()).status).toBe(401);

    // The longest: two hours for a session opened under the first file, eight for one opened under the second.
    await s.write("access:\n  session:\n    idleMinutes: 60\n    maxHours: 2\n");
    await s.w.night();
    const short = s.browser();
    expect(await short.signIn("alice", 1)).toBe(ALLOWED);
    await s.write("access:\n  session:\n    idleMinutes: 60\n    maxHours: 8\n");
    await s.w.night();
    const long = s.browser();
    expect(await long.signIn("alice", 1)).toBe(ALLOWED);
    for (let step = 0; step < 3; step++) {
      s.pass(50);
      expect([(await short.session()).status, (await long.session()).status]).toEqual(step < 2 ? [200, 200] : [401, 200]);
    }
  }, 180_000);

  test("badges are served from the run that reads `badges: true`, and no longer from the run that reads it gone", async () => {
    const s = await served();
    await s.w.night("full");
    const id = await s.w.repositoryId("api");
    const key = (await s.w.installation.db.selectFrom("repository").select("badge_key").where("id", "=", id).executeTakeFirstOrThrow())
      .badge_key;
    const where = async () => {
      const response = await s.app.request(`${SITE}/api/v1/repositories/${id}/badge`, { headers: { authorization: `Bearer ${TOKEN}` } });
      return (await response.json()) as Json;
    };
    const image = async () => (await s.app.request(`${SITE}/badges/${key}.svg`)).status;
    expect([await where(), await image()]).toEqual([{ enabled: false, path: null }, 404]);

    await s.write("access:\n  badges: true\n");
    expect(await image()).toBe(404);
    await s.w.night();
    expect([await where(), await image()]).toEqual([{ enabled: true, path: `/badges/${key}.svg` }, 200]);

    await s.write("");
    await s.w.night();
    expect([await where(), await image()]).toEqual([{ enabled: false, path: null }, 404]);
  }, 180_000);
});

describe("a variable of the environment, until 1.0", () => {
  const started: StartedAccess = { users: ["erin"], organizationMembers: false, idleMinutes: 15, maxHours: 1, badges: true };
  const read = (access: string) => parseConfiguration(`apiVersion: lanterna-rubra/v1\nkind: Config\n${access}`);

  test("field by field: what the file has, then what the process was started with, then the default", () => {
    const defaults: Access = { users: [], organizationMembers: true, idleMs: 720 * 60_000, maxMs: 168 * 3_600_000, badges: false };
    expect(accessOf(undefined)).toEqual(defaults);
    expect(accessOf(read(""))).toEqual(defaults);
    // The file says nothing: every field is the variable's.
    expect(accessOf(read(""), started)).toEqual({
      users: ["erin"],
      organizationMembers: false,
      idleMs: 15 * 60_000,
      maxMs: 3_600_000,
      badges: true,
    });
    // The file says some: those hold, and the others are still the variable's.
    expect(accessOf(read("access:\n  signIn:\n    users: []\n  badges: false\n"), started)).toEqual({
      users: [],
      organizationMembers: false,
      idleMs: 15 * 60_000,
      maxMs: 3_600_000,
      badges: false,
    });
    // A session is never idle for longer than it lasts, whichever place said which.
    expect(accessOf(read("access:\n  session:\n    idleMinutes: 600\n"), started)).toMatchObject({ idleMs: 3_600_000, maxMs: 3_600_000 });
    expect(accessOf(read("access:\n  session:\n    maxHours: 24\n"), { idleMinutes: 3000 })).toMatchObject({
      idleMs: 24 * 3_600_000,
      maxMs: 24 * 3_600_000,
    });
  });

  test("an installation started with variables keeps to them until the file says otherwise, and before any run", async () => {
    const s = await served({ started });
    expect(await s.access()).toMatchObject({ users: ["erin"], organizationMembers: false, badges: true });
    await s.w.night("full");
    expect(await s.browser().signIn("alice", 1)).toBe(REFUSED);
    expect(await s.browser().signIn("erin", 5)).toBe(ALLOWED);
    await s.write("access:\n  signIn:\n    organizationMembers: true\n");
    await s.w.night();
    expect(await s.browser().signIn("alice", 1)).toBe(ALLOWED);
    // The field the file does not have is still the variable's.
    expect(await s.browser().signIn("erin", 5)).toBe(ALLOWED);
    expect((await s.access()).badges).toBe(true);
  }, 180_000);

  test("the database is asked again only when the last answer is older than the hold", async () => {
    let at = 1_000_000;
    const s = await served({ holdMs: 5_000, clock: () => at });
    await s.w.night("full");
    expect((await s.access()).badges).toBe(false);
    await s.write("access:\n  badges: true\n");
    await s.w.night();
    // Read, but not asked about yet.
    at += 4_999;
    expect((await s.access()).badges).toBe(false);
    at += 1;
    expect((await s.access()).badges).toBe(true);
  }, 180_000);
});
