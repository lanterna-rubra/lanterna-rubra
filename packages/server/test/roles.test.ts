import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FakeGitHub, generateEstate } from "@lanterna-rubra/provider-github/fake";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { configYaml } from "../src/testing.ts";
import { parseMetrics, standInCollector } from "./metrics-page.ts";
import {
  API_TOKEN,
  appKeys,
  controlRepoFiles,
  FILES_GIVEN_UP,
  INTERNAL_TOKEN,
  NETWORK_GIVEN_UP,
  TEST_ISOLATION,
  until,
} from "./support.ts";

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
  /** The "server started" line itself. */
  startedLine: Promise<Json>;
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
    let resolveStarted: (line: Json) => void = () => {};
    const startedLine = new Promise<Json>((resolve) => {
      resolveStarted = resolve;
    });
    const url = startedLine.then((line) => line.url as string);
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
            if (entry.message === "server started") resolveStarted(entry);
          } catch {
            lines.push({ raw: line });
          }
        }
      }
    })();
    void (async () => {
      for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) errors += chunk;
    })();
    const handle = { process: child, lines, stderr: () => errors, url, startedLine };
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
    fake.addRepository({
      name: "lanterna-control",
      files: await controlRepoFiles(configYaml("    pacePerMinute: 0\n")),
      description: "Control repo",
    });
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

    // A stand-in for the operator's collector, and a page of metrics on a port of its own, for
    // the scheduler and the workers. The API server is left as it comes: with neither.
    const COLLECTOR_KEY = "c0llector-key-for-the-test";
    const collectorKeys = new Set<string | null>();
    const collector = standInCollector((request) => void collectorKeys.add(request.headers.get("authorization")));
    const observed = {
      LR_METRICS_PORT: "0",
      LR_TRACE_JOB_RATIO: "1",
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
      OTEL_EXPORTER_OTLP_HEADERS: `authorization=Bearer ${COLLECTOR_KEY}`,
      OTEL_RESOURCE_ATTRIBUTES: "deployment.environment=test",
    };

    const scheduler = start("scheduler", {
      ...observed,
      LR_CONTROL_REPO: "https://github.com/acme/lanterna-control",
      LR_GITHUB_APP_ID: "4242",
      LR_GITHUB_PRIVATE_KEY: keys.privateKey,
      LR_GITHUB_API_URL: fake.url,
      LR_INTERNAL_TOKEN: INTERNAL_TOKEN,
    });
    const schedulerUrl = await scheduler.url;
    // Workers hold no provider credential: only the address of the scheduler and the shared secret.
    const workerEnv = {
      LR_BROKER_URL: schedulerUrl,
      LR_INTERNAL_TOKEN: INTERNAL_TOKEN,
      LR_GITHUB_API_URL: fake.url,
      LR_WORKER_CONCURRENCY: "2",
      LR_ISOLATION: TEST_ISOLATION,
      ...observed,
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

    // The metrics of each process, read the way a scraper reads them.
    const pageOf = async (role: Role) => {
      const address = (await role.startedLine).metrics as string;
      const response = await fetch(address);
      expect([response.status, response.headers.get("content-type")]).toEqual([200, "text/plain; version=0.0.4; charset=utf-8"]);
      const text = await response.text();
      return { text, page: parseMetrics(text), address };
    };
    const schedulerPage = await pageOf(scheduler);
    const workerPages = [await pageOf(workers[0] as Role), await pageOf(workers[1] as Role)];
    const pages = [schedulerPage, ...workerPages];
    // The page is on a port of its own, and the port the role serves on has none.
    expect(new URL(schedulerPage.address).port).not.toBe(new URL(schedulerUrl).port);
    expect((await fetch(`${schedulerUrl}/metrics`)).status).toBe(404);
    expect((await fetch(`${workerUrl}/metrics`)).status).toBe(404);
    // Off unless asked for: the API server was not asked, listens on one port, and says nothing of metrics or traces.
    const apiStarted = await api.startedLine;
    expect(apiStarted.metrics).toBeUndefined();
    expect(apiStarted.traces).toBeUndefined();
    // (Where the build carries the web UI, that address is one of its pages; it is never the metrics.)
    expect((await fetch(`${apiUrl}/metrics`)).headers.get("content-type")).not.toContain("text/plain");
    expect((await scheduler.startedLine).traces).toBe(collector.url);

    const version = (await scheduler.startedLine).version as string;
    expect(schedulerPage.page.value("lr_build_info", { version, role: "scheduler", isolation: "" })).toBe(1);
    for (const { page } of workerPages) expect(page.value("lr_build_info", { version, role: "worker", isolation: TEST_ISOLATION })).toBe(1);
    for (const { page } of pages) {
      expect(page.value("process_resident_memory_bytes")).toBeGreaterThan(1_000_000);
      expect(page.value("lr_database_connections", { state: "in_use" })).toBeGreaterThanOrEqual(0);
    }
    // The scheduler says what is the installation's: the run, the estate, the workers, the budgets.
    expect(schedulerPage.page.value("lr_scheduler_leader")).toBe(1);
    expect(schedulerPage.page.value("lr_runs_total", { kind: "full", status: "completed" })).toBe(1);
    expect(schedulerPage.page.value("lr_last_run_repositories", { state: "evaluated" })).toBe(31);
    expect(schedulerPage.page.value("lr_workers")).toBe(2);
    expect(schedulerPage.page.value("lr_worker_slots")).toBe(4);
    expect(schedulerPage.page.value("lr_provider_budget_remaining", { connection: "main", resource: "core" })).toBeGreaterThan(0);
    // The workers say what is theirs, and none of the installation's.
    expect(workerPages.reduce((sum, { page }) => sum + (page.value("lr_jobs_ended_total", { outcome: "completed" }) ?? 0), 0)).toBe(31);
    expect(workerPages.reduce((sum, { page }) => sum + (page.value("lr_job_seconds_count") ?? 0), 0)).toBe(31);
    for (const { page } of workerPages) {
      expect(page.of("lr_workers")).toEqual([]);
      expect(page.of("lr_runs_total")).toEqual([]);
      expect(page.value("lr_jobs_ended_total", { outcome: "completed" })).toBeGreaterThan(0);
    }
    // Every request the provider received was counted by the process that made it.
    const counted = pages.reduce((sum, { page }) => sum + page.sum("lr_provider_requests_total"), 0);
    // The control repo is fetched before there is any connection: its requests are counted under a name of their own.
    expect(schedulerPage.page.sum("lr_provider_requests_total", { connection: "(control)" })).toBe(5);
    expect(new Set(pages.flatMap(({ page }) => page.of("lr_provider_requests_total").map((sample) => sample.labels.connection)))).toEqual(
      new Set(["main", "(control)"]),
    );
    expect(counted).toBe(Object.values(fake.requests).reduce((sum, count) => sum + count, 0));
    expect(workerPages.reduce((sum, { page }) => sum + page.sum("lr_provider_requests_total", { kind: "content.archive" }), 0)).toBe(31);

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
    if (FILES_GIVEN_UP && NETWORK_GIVEN_UP) {
      // And each worker saw a recipe process give up the file system and the network before taking a job.
      for (const worker of workers)
        expect(worker.lines.map((line) => line.message)).toContain(
          "recipe processes open no file, start no program, open no connection, and are closed to each other",
        );
    }

    // SIGTERM is a clean stop for every role.
    for (const role of running) role.process.kill("SIGTERM");
    expect(await Promise.all(running.map((role) => role.process.exited))).toEqual([0, 0, 0, 0]);
    for (const role of running) expect(role.lines.some((line) => line.message === "shutting down")).toBe(true);

    // What was waiting to be sent when the processes were told to stop was sent: the run is one
    // trace, told by three processes that share nothing but the database and the token endpoint.
    const spans = collector.spans;
    const runTrace = (await database.db.selectFrom("run").select("trace").executeTakeFirstOrThrow()).trace as string;
    const [, traceId, rootId] = runTrace.split("-");
    expect(new Set(spans.map((span) => span.traceId))).toEqual(new Set([traceId as string]));
    expect([...collectorKeys]).toEqual([`Bearer ${COLLECTOR_KEY}`]);
    const byId = new Map(spans.map((span) => [span.spanId, span]));
    expect(byId.size).toBe(spans.length);
    const roots = spans.filter((span) => span.parentSpanId === undefined);
    expect(roots.map((span) => [span.name, span.spanId, span.resource["lr.role"]])).toEqual([["run full", rootId, "scheduler"]]);
    expect(roots[0]?.resource).toMatchObject({
      "service.name": "lanterna-rubra",
      "service.version": version,
      "deployment.environment": "test",
    });
    for (const span of spans) if (span.parentSpanId !== undefined) expect(byId.has(span.parentSpanId), span.name).toBe(true);
    const stages = spans.filter((span) => span.name.startsWith("stage "));
    expect(stages.length).toBe(7);
    expect(stages.every((span) => span.parentSpanId === rootId && span.resource["lr.role"] === "scheduler")).toBe(true);
    // A job is a worker's span under the scheduler's stage, by nothing but the run's row.
    const evaluate = stages.find((span) => span.name === "stage evaluate");
    const jobSpans = spans.filter((span) => span.name === "job");
    expect(jobSpans.length).toBe(31);
    expect(jobSpans.every((span) => span.parentSpanId === evaluate?.spanId && span.resource["lr.role"] === "worker")).toBe(true);
    expect(new Set(jobSpans.map((span) => span.resource["service.instance.id"])).size).toBe(2);
    // The token a worker asks the scheduler for: the scheduler's span is under the worker's, over HTTP.
    const issued = spans.filter((span) => span.name === "token issue");
    expect(issued.length).toBe(31);
    for (const span of issued) {
      const asked = byId.get(span.parentSpanId as string);
      expect([span.resource["lr.role"], span.kind, asked?.name, asked?.resource["lr.role"]]).toEqual(["scheduler", 2, "token", "worker"]);
      expect(byId.get(asked?.parentSpanId as string)?.name).toBe("job");
    }
    // And every request to the provider is a span under what asked for it, with its kind and its status, and no address.
    const requests = spans.filter((span) => span.name.startsWith("provider "));
    expect(requests.length).toBe(counted);
    expect(requests.every((span) => span.kind === 3 && span.attributes["http.response.status_code"] !== undefined)).toBe(true);
    const archives = requests.filter((span) => span.name === "provider content.archive");
    // The estate's, each under the download of its job; and the control repo's, under the stage that builds the catalog.
    expect(archives.map((span) => byId.get(span.parentSpanId as string)?.name).sort()).toEqual([
      ...Array.from({ length: 31 }, () => "download"),
      "stage catalog",
    ]);
    expect(JSON.stringify(requests.map((span) => [span.name, span.attributes, span.events]))).not.toContain(new URL(fake.url).host);
    // Every line the scheduler logged while it drove the run names the trace, and the span it was written in.
    const within = scheduler.lines.filter((line) => line.trace !== undefined);
    expect(within.every((line) => line.trace === traceId && byId.has(line.span))).toBe(true);
    expect(within.filter((line) => line.message === "stage finished").map((line) => byId.get(line.span)?.name)).toEqual(
      ["catalog", "inventory", "plan", "evaluate", "resolve", "remediate", "finalize"].map((stage) => `stage ${stage}`),
    );
    expect(scheduler.lines.find((line) => line.message === "server started")?.trace).toBeUndefined();
    // Nothing secret was written to any log.
    const everything = JSON.stringify(started.map((role) => [role.lines, role.stderr()]));
    // Nor to a page of metrics, nor into a span — and the collector's key is in no log either.
    const left = JSON.stringify([pages.map(({ text }) => text), collector.bodies]);
    for (const secret of [API_TOKEN, INTERNAL_TOKEN, keys.privateKey.split("\n")[1] as string, ...fake.tokens.keys()]) {
      expect(everything).not.toContain(secret);
      expect(left).not.toContain(secret);
    }
    expect(everything).not.toContain(COLLECTOR_KEY);
    expect(left).not.toContain(COLLECTOR_KEY);
    await collector.stop();
  }, 240_000);

  test("every role serves its metrics when it is given a port for them", async () => {
    const app = { LR_GITHUB_APP_ID: "4242", LR_GITHUB_PRIVATE_KEY: keys.privateKey, LR_GITHUB_API_URL: fake.url };
    const roles: Record<string, Record<string, string>> = {
      api: { LR_API_TOKENS: `ci:${API_TOKEN}` },
      remediator: app,
      scheduler: { ...app, LR_CONTROL_REPO: "https://github.com/acme/lanterna-control", LR_INTERNAL_TOKEN: INTERNAL_TOKEN },
      all: {
        ...app,
        LR_CONTROL_REPO: "https://github.com/acme/lanterna-control",
        LR_API_TOKENS: `ci:${API_TOKEN}`,
        LR_ISOLATION: TEST_ISOLATION,
      },
    };
    const running = Object.entries(roles).map(([role, env]) => ({ role, handle: start(role, { ...env, LR_METRICS_PORT: "0" }) }));
    try {
      for (const { role, handle } of running) {
        const line = await handle.startedLine;
        const response = await fetch(line.metrics as string);
        expect([role, response.status]).toEqual([role, 200]);
        const page = parseMetrics(await response.text());
        const info = page.of("lr_build_info");
        expect(info.map((sample) => [sample.labels.role, sample.labels.version, sample.value])).toEqual([[role, line.version, 1]]);
        expect(info[0]?.labels.isolation).toBe(role === "all" ? TEST_ISOLATION : "");
        expect(page.value("process_start_time_seconds")).toBeGreaterThan(Date.now() / 1000 - 600);
        // The port people are served on is another, and has no such page.
        expect(new URL(line.metrics as string).port).not.toBe(new URL(line.url as string).port);
        // A process that was asked for its health has counted the asking, under the pattern of the route.
        expect((await fetch(`${line.url}/healthz`)).status).toBe(200);
        const after = parseMetrics(await (await fetch(line.metrics as string)).text());
        expect(after.value("lr_http_requests_total", { route: "/healthz", method: "GET", class: "2xx" })).toBe(1);
        // No collector was named: nothing is traced, and the line that says how the process started says so.
        expect(line.traces).toBeUndefined();
      }
    } finally {
      for (const { handle } of running) handle.process.kill("SIGTERM");
      expect(await Promise.all(running.map(({ handle }) => handle.process.exited))).toEqual([0, 0, 0, 0]);
    }
  }, 120_000);
});
