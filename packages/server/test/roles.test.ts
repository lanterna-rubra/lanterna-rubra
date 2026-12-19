import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FakeGitHub, generateEstate } from "@lanterna-rubra/provider-github/fake";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { configYaml } from "../src/testing.ts";
import { API_TOKEN, appKeys, controlRepoFiles, FILES_GIVEN_UP, INTERNAL_TOKEN, TEST_ISOLATION, until } from "./support.ts";

// Responses are checked by the assertions, not by the compiler.
type Json = any;

// LR_SERVER_BIN points the suite at a compiled executable instead of the sources.
const COMMAND = process.env.LR_SERVER_BIN ? [process.env.LR_SERVER_BIN] : [process.execPath, join(import.meta.dir, "../src/bin.ts")];

interface Role {
  process: ReturnType<typeof Bun.spawn>;
  lines: Json[];
  stderr: () => string;
  /** The address from the "server started" line. */
  url: Promise<string>;
}

/**
 * The deployment that the documentation describes, with real operating-system processes:
 * `migrate` once, then one scheduler, two workers and one API server, sharing only the
 * database — and, between workers and scheduler, the token endpoint.
 */
describe("roles as separate processes", () => {
  let fake: FakeGitHub;
  let database: TestDatabase;
  let workDir: string;
  const keys = appKeys();
  const started: Role[] = [];
  let base: Record<string, string>;

  function start(role: string, env: Record<string, string>): Role {
    const child = Bun.spawn([...COMMAND, role], { env: { PATH: process.env.PATH ?? "", ...base, ...env }, stdout: "pipe", stderr: "pipe" });
    const lines: Json[] = [];
    let errors = "";
    let resolveUrl: (url: string) => void = () => {};
    const url = new Promise<string>((resolve) => {
      resolveUrl = resolve;
    });
    void (async () => {
      let buffer = "";
      for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          try {
            const entry = JSON.parse(line);
            lines.push(entry);
            if (entry.message === "server started") resolveUrl(entry.url);
          } catch {
            lines.push({ raw: line });
          }
        }
      }
    })();
    void (async () => {
      for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) errors += chunk;
    })();
    const handle = { process: child, lines, stderr: () => errors, url };
    started.push(handle);
    return handle;
  }
  const run = async (role: string, env: Record<string, string>) => {
    const handle = start(role, env);
    const code = await handle.process.exited;
    return { code, stderr: handle.stderr(), lines: handle.lines };
  };

  beforeAll(async () => {
    fake = new FakeGitHub({ owner: "acme", appPublicKey: keys.publicKey }).start();
    generateEstate(fake, 30);
    fake.addRepository({ name: "lanterna-control", files: await controlRepoFiles(configYaml()), description: "Control repo" });
    database = await testDatabase({ migrate: false, poolSize: 3 });
    workDir = await mkdtemp(join(tmpdir(), "lr-roles-"));
    base = { LR_DATABASE_URL: database.url, LR_HOST: "127.0.0.1", LR_PORT: "0", LR_WORK_DIR: workDir };
  }, 120_000);

  afterAll(async () => {
    for (const role of started) role.process.kill("SIGKILL");
    await Promise.all(started.map((role) => role.process.exited));
    await fake?.stop();
    await database?.close();
    if (workDir) await rm(workDir, { recursive: true, force: true });
  });

  test("a role refuses to start on a database that was not migrated, and says what to run", async () => {
    const api = await run("api", { LR_API_TOKENS: `ci:${API_TOKEN}` });
    expect(api.code).toBe(1);
    expect(api.stderr).toContain('Run "lanterna-rubra migrate" first.');
  }, 60_000);

  test("configuration mistakes end the process at once with every problem listed", async () => {
    const worker = await run("worker", { LR_GITHUB_TOKEN: "fake-personal-token" });
    expect(worker.code).toBe(2);
    expect(worker.stderr).toBe(
      "lanterna-rubra: the configuration is not valid\n  LR_BROKER_URL: required. Where a scheduler listens, for example http://scheduler:8080.\n  LR_INTERNAL_TOKEN: required. The secret workers and schedulers share.\n  A worker must not be given provider credentials (LR_GITHUB_*): it gets a token per job from the scheduler.\n",
    );
    expect((await run("conductor", {})).code).toBe(2);
  }, 60_000);

  test("the OpenAPI document arrives whole through a pipe", async () => {
    // It is larger than a pipe's buffer: the process must not exit before it is written.
    const child = Bun.spawn([...COMMAND, "openapi"], { stdout: "pipe", stderr: "pipe" });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(code).toBe(0);
    expect(text.length).toBeGreaterThan(100_000);
    expect(Object.keys(JSON.parse(text).paths).length).toBe(56);
  }, 60_000);

  test("migrate, then a scheduler, two workers and an API server complete the first run together", async () => {
    const migration = await run("migrate", {});
    expect(migration.code).toBe(0);
    // The schema, and then the history from before scores — of which a new installation has none.
    expect(migration.lines.map((line) => line.message)).toEqual([
      "database migrated",
      "history back-fill: there is no history from before to derive",
    ]);
    expect((await run("migrate", {})).lines.map((line) => line.message)).toEqual(["database is up to date"]);

    const scheduler = start("scheduler", {
      LR_CONTROL_REPO: "https://github.com/acme/lanterna-control",
      LR_GITHUB_APP_ID: "4242",
      LR_GITHUB_PRIVATE_KEY: keys.privateKey,
      LR_GITHUB_API_URL: fake.url,
      LR_INTERNAL_TOKEN: INTERNAL_TOKEN,
      LR_PROVIDER_POINTS_PER_MINUTE: "0",
    });
    const schedulerUrl = await scheduler.url;
    // Workers hold no provider credential: only the address of the scheduler and the shared secret.
    const workerEnv = {
      LR_BROKER_URL: schedulerUrl,
      LR_INTERNAL_TOKEN: INTERNAL_TOKEN,
      LR_GITHUB_API_URL: fake.url,
      LR_WORKER_CONCURRENCY: "2",
      LR_ISOLATION: TEST_ISOLATION,
    };
    const workers = [start("worker", workerEnv), start("worker", workerEnv)];
    const api = start("api", { LR_API_TOKENS: `ci:${API_TOKEN}` });
    const apiUrl = await api.url;
    const get = async (path: string) =>
      (await (await fetch(`${apiUrl}/api/v1${path}`, { headers: { authorization: `Bearer ${API_TOKEN}` } })).json()) as Json;

    const status = await until(async () => {
      const current = await get("/status");
      return current.currentRun === null && current.lastFinishedRun !== null ? current : undefined;
    }, 120_000);
    expect(status.lastFinishedRun).toMatchObject({ status: "completed", kind: "full", trigger: "startup" });
    expect(status.lastFinishedRun.health.repositories).toMatchObject({ planned: 31, evaluated: 31, failed: 0 });
    expect(status.lastFinishedRun.health.errors).toEqual({});
    expect(status.workers.length).toBe(2);
    expect(status.scheduler.leader).not.toBeNull();

    // Both workers took part, and every archive was fetched with a token the scheduler issued for that job.
    const jobs = await database.db.selectFrom("job").select(["worker_id", "status"]).execute();
    expect(jobs.every((job) => job.status === "done")).toBe(true);
    expect(new Set(jobs.map((job) => job.worker_id)).size).toBe(2);
    expect(fake.requests["rest.tarball"]).toBe(31 + 1); // the estate, and the control repo

    // Each process serves only what its role is for.
    const workerUrl = await (workers[0] as Role).url;
    expect((await fetch(`${workerUrl}/healthz`)).status).toBe(200);
    expect((await fetch(`${workerUrl}/api/v1/status`, { headers: { authorization: `Bearer ${API_TOKEN}` } })).status).toBe(404);
    expect((await fetch(`${schedulerUrl}/api/v1/status`, { headers: { authorization: `Bearer ${API_TOKEN}` } })).status).toBe(404);
    expect(
      (
        await fetch(`${apiUrl}/internal/v1/token`, {
          method: "POST",
          headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${schedulerUrl}/internal/v1/token`, {
          method: "POST",
          headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(401);

    // The API role also serves the web UI, where this build carries one; no other role does.
    const carried = process.env.LR_SERVER_BIN !== undefined || existsSync(join(import.meta.dir, "../../ui/dist/index.html"));
    const front = await fetch(`${apiUrl}/repositories`);
    expect([front.status, front.headers.get("content-type")]).toEqual(
      carried ? [200, "text/html; charset=utf-8"] : [404, "application/json"],
    );
    expect(api.lines.some((line) => String(line.message).startsWith("this build carries no web UI"))).toBe(!carried);
    if (carried) {
      const asset = /src="(\/assets\/[^"]+\.js)"/.exec(await front.text())?.[1] as string;
      const script = await fetch(`${apiUrl}${asset}`);
      expect([script.status, script.headers.get("cache-control")]).toEqual([200, "public, max-age=31536000, immutable"]);
    }
    expect((await fetch(`${workerUrl}/`)).status).toBe(404);
    expect((await fetch(`${schedulerUrl}/`)).status).toBe(404);

    const running = [scheduler, ...workers, api];
    if (process.platform === "linux") {
      // Every role holds something in its environment — the scheduler, the App's key. This test
      // runs as the same user a recipe process would, and cannot read any of it.
      for (const role of running) {
        let outcome: string;
        try {
          outcome = `read ${readFileSync(`/proc/${role.process.pid}/environ`).length} bytes`;
        } catch (error) {
          outcome = (error as NodeJS.ErrnoException).code ?? "refused";
        }
        expect(outcome).toBe("EACCES");
        expect(role.lines.some((line) => String(line.message).startsWith("this process could not be closed"))).toBe(false);
      }
    }
    // Each worker can measure the memory of its recipe processes — also from the executable, in
    // a container that has no `ps` — so the memory limit is one.
    for (const worker of workers)
      expect(worker.lines.some((line) => String(line.message).startsWith("the memory of a recipe process cannot be measured"))).toBe(false);
    if (FILES_GIVEN_UP) {
      // And each worker saw a recipe process give up the file system before taking a job.
      for (const worker of workers)
        expect(worker.lines.map((line) => line.message)).toContain(
          "recipe processes open no file, start no program, and are closed to each other",
        );
    }

    // SIGTERM is a clean stop for every role.
    for (const role of running) role.process.kill("SIGTERM");
    expect(await Promise.all(running.map((role) => role.process.exited))).toEqual([0, 0, 0, 0]);
    for (const role of running) expect(role.lines.some((line) => line.message === "shutting down")).toBe(true);
    // Nothing secret was written to any log.
    const everything = JSON.stringify(started.map((role) => [role.lines, role.stderr()]));
    for (const secret of [API_TOKEN, INTERNAL_TOKEN, keys.privateKey.split("\n")[1] as string, ...fake.tokens.keys()])
      expect(everything).not.toContain(secret);
  }, 240_000);
});
