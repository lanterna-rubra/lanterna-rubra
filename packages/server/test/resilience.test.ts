import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { MemoryProvider } from "@lanterna-rubra/core";
import { FakeGitHub, generateEstate } from "@lanterna-rubra/provider-github/fake";
import { createRun, getRun, type RunRow } from "@lanterna-rubra/store";

import { collectInstallation } from "../src/installation-metrics.ts";
import { BrokerRefusedError, BrokerUnreachableError, httpBroker, issueToken, Pacer } from "../src/run/broker.ts";
import { Scheduler } from "../src/run/scheduler.ts";
import { createTelemetry } from "../src/telemetry/index.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, writeControlRepo } from "../src/testing.ts";
import { githubKit, providerObserver, rateLimitReporter } from "../src/wiring.ts";
import { createApp } from "./app.ts";
import { parseMetrics } from "./metrics-page.ts";
import { appKeys, INTERNAL_TOKEN, until } from "./support.ts";

const slow = (ms: number) => `export default {
  id: "slow-check", version: "1.0.0", title: "Slow check", description: "Takes a while.", severity: "low", inputs: ["content"],
  async check(ctx) {
    await new Promise((resolve) => setTimeout(resolve, ${ms}));
    return (await ctx.files.exists("README.md")) ? { status: "pass" } : { status: "fail", message: "No README" };
  },
};
`;
const throws = `export default {
  id: "always-throws", version: "1.0.0", title: "Always throws", description: "Broken.", severity: "low", inputs: ["settings"],
  async check() { throw new Error("this recipe is broken"); },
};
`;
const settingsOnly = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: is-private, version: 1.0.0, title: Repository is private, description: Private only., severity: low }
spec:
  check:
    setting: { path: visibility, equals: private }
  failureMessage: Not private
`;

const estate = (count: number) =>
  new MemoryProvider("acme", {
    repositories: Array.from({ length: count }, (_, index) => ({
      name: `repo-${String(index).padStart(2, "0")}`,
      files: (index % 2 === 0 ? { "README.md": "# hi" } : { "main.go": "package main" }) as Record<string, string>,
      settings: { visibility: "private" } as never,
    })),
  });

let installation: TestInstallation | undefined;
let control: string | undefined;
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step().catch(() => {});
  await installation?.close();
  installation = undefined;
  if (control) await rm(control, { recursive: true, force: true });
});

/** Start a run and keep a scheduler working on it in the background. */
function drive(target: TestInstallation, scheduler = target.scheduler) {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      await scheduler.tick().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      await loop;
    },
  };
}
const doneJobs = async (target: TestInstallation, runId: number) =>
  Number(
    (
      await target.db
        .selectFrom("job")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .where("run_id", "=", runId)
        .where("status", "=", "done")
        .executeTakeFirstOrThrow()
    ).n,
  );
// The observer shares the installation's connections, so when a test cuts them a look may fail
// like anything else. A look that failed says nothing; the next one decides.
const finishedRun = (target: TestInstallation, runId: number) =>
  until(async () => {
    const run = await getRun(target.db, runId).catch(() => undefined);
    return run?.status === "completed" || run?.status === "failed" ? (run as RunRow) : undefined;
  }, 90_000);
const evaluationsPerPair = async (target: TestInstallation, runId: number) =>
  (
    await target.db
      .selectFrom("evaluation")
      .select(["repository_id", "recipe_id", (eb) => eb.fn.countAll<number>().as("n")])
      .where("run_id", "=", runId)
      .groupBy(["repository_id", "recipe_id"])
      .execute()
  ).map((row) => Number(row.n));

describe("a run survives what goes wrong around it", () => {
  test("a worker that is killed mid-run loses nothing and repeats nothing that was finished", async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(150),
    });
    installation = await testInstallation({
      control,
      kit: providerKit({ main: estate(16) }),
      workers: 2,
      worker: { concurrency: 2, leaseMs: 900 },
    });
    const run = await createRun(installation.db, { kind: "incremental", trigger: "api" });
    const driver = drive(installation);
    const victim = installation.workers[0] as TestInstallation["workers"][number];
    const heldByVictim = () =>
      (installation as TestInstallation).db
        .selectFrom("job")
        .select("id")
        .where("run_id", "=", run.id)
        .where("worker_id", "=", victim.id)
        .where("status", "=", "active")
        .execute();
    // Mid-run, and while the victim holds a job: a moment picked by the count of finished jobs
    // alone is, now and then, one in which it holds none, and then nothing is being tested.
    await until(async () => (await doneJobs(installation as TestInstallation, run.id)) >= 3 && (await heldByVictim()).length > 0);
    await victim.kill();
    const inFlight = await heldByVictim();

    const finished = await finishedRun(installation, run.id);
    await driver.stop();
    expect(finished.status).toBe("completed");
    expect((finished.health as { repositories: object }).repositories).toMatchObject({ planned: 16, evaluated: 16, failed: 0 });
    // Exactly one evaluation per pair: finished repositories were not evaluated again, and the
    // ones the dead worker held were evaluated once, by the other worker.
    const counts = await evaluationsPerPair(installation, run.id);
    expect(counts).toEqual(Array(16).fill(1));
    expect(inFlight.length).toBeGreaterThan(0);
    const rescued = await installation.db
      .selectFrom("job")
      .select(["attempts", "worker_id"])
      .where(
        "id",
        "in",
        inFlight.map((job) => job.id),
      )
      .execute();
    expect(rescued.every((job) => job.attempts === 2 && job.worker_id !== victim.id)).toBe(true);
  }, 120_000);

  test("a worker that joins mid-run takes its share; one that is asked to stop finishes what it holds", async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(120),
    });
    installation = await testInstallation({ control, kit: providerKit({ main: estate(16) }), workers: 1, worker: { concurrency: 1 } });
    const run = await createRun(installation.db, { kind: "incremental", trigger: "api" });
    const driver = drive(installation);
    await until(async () => (await doneJobs(installation as TestInstallation, run.id)) >= 2);
    const joined = await installation.addWorker({ concurrency: 3 });
    await until(async () => joined.completed >= 2);
    const first = installation.workers[0] as TestInstallation["workers"][number];
    await first.stop();
    // Nothing was left behind by the worker that stopped.
    expect(
      await installation.db.selectFrom("job").select("id").where("worker_id", "=", first.id).where("status", "=", "active").execute(),
    ).toEqual([]);
    const finished = await finishedRun(installation, run.id);
    await driver.stop();
    expect(finished.status).toBe("completed");
    expect(await evaluationsPerPair(installation, run.id)).toEqual(Array(16).fill(1));
    expect(first.completed + joined.completed).toBe(16);
  }, 120_000);

  test("a scheduler that disappears is replaced, and the run continues from where it was", async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(150),
    });
    const provider = estate(14);
    installation = await testInstallation({
      control,
      kit: providerKit({ main: provider }),
      workers: 1,
      worker: { concurrency: 2 },
      scheduler: { leaseMs: 800, tickMs: 20, pollMs: 20 },
    });
    const run = await createRun(installation.db, { kind: "incremental", trigger: "api" });
    const first = drive(installation);
    await until(async () => (await doneJobs(installation as TestInstallation, run.id)) >= 2);
    const before = (await getRun(installation.db, run.id)) as RunRow;
    const inventoryCalls = provider.requests.inventory;
    await installation.scheduler.kill();
    await first.stop();
    expect(((await getRun(installation.db, run.id)) as RunRow).status).toBe("running");

    const standby = new Scheduler(installation.deps, { leaseMs: 800, tickMs: 20, pollMs: 20 });
    // The lease of the scheduler that vanished is still valid: nobody else may lead yet.
    expect(await standby.tick()).toBe("standby");
    const second = drive(installation, standby);
    const finished = await finishedRun(installation, run.id);
    await second.stop();
    expect(finished.status).toBe("completed");
    // The stages that were done stayed done: same records, no second inventory, no second plan.
    expect(finished.stages.catalog).toEqual(before.stages.catalog as never);
    expect(finished.stages.inventory).toEqual(before.stages.inventory as never);
    expect(finished.stages.plan).toEqual(before.stages.plan as never);
    expect(provider.requests.inventory).toBe(inventoryCalls);
    expect(await evaluationsPerPair(installation, run.id)).toEqual(Array(14).fill(1));
    expect(
      installation.logs.filter((line) => line.message === "stage started" && line.stage === "evaluate").map((line) => line.resumed),
    ).toEqual([false, true]);
  }, 120_000);

  test("losing every database connection mid-run delays the run and loses nothing", async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(120),
    });
    installation = await testInstallation({
      control,
      kit: providerKit({ main: estate(16) }),
      workers: 2,
      worker: { concurrency: 2, leaseMs: 900 },
    });
    const run = await createRun(installation.db, { kind: "incremental", trigger: "api" });
    const driver = drive(installation);
    await until(async () => (await doneJobs(installation as TestInstallation, run.id)) >= 3);
    const killed = await installation.database.terminateConnections();
    expect(killed).toBeGreaterThan(0);

    const finished = await finishedRun(installation, run.id);
    await driver.stop();
    expect(finished.status).toBe("completed");
    expect((finished.health as { repositories: object }).repositories).toMatchObject({ evaluated: 16, failed: 0 });
    expect(await evaluationsPerPair(installation, run.id)).toEqual(Array(16).fill(1));
  }, 120_000);

  test("a repository that cannot be fetched and a recipe that always throws do not fail the run", async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml(
        "catalog:\n  standard: false\nexecution:\n  maxAttempts: 2\ncircuitBreaker:\n  minSample: 5\n  errorRatio: 0.2\n",
      ),
      "recipes/slow-check.ts": slow(1),
      "recipes/always-throws.ts": throws,
      "recipes/is-private.yml": settingsOnly,
    });
    const provider = estate(14);
    provider.unavailable.add("repo-03");
    installation = await testInstallation({ control, kit: providerKit({ main: provider }), workers: 1, worker: { concurrency: 1 } });
    const run = await installation.run();
    expect(run.status).toBe("completed");
    const health = run.health as { repositories: Record<string, number>; errors: Record<string, number>; suspendedRecipes: string[] };
    expect(health.repositories).toMatchObject({ planned: 14, evaluated: 13, failed: 1 });
    expect(health.suspendedRecipes).toEqual(["always-throws"]);

    const rows = await installation.db
      .selectFrom("result_state")
      .innerJoin("repository", "repository.id", "result_state.repository_id")
      .select(["repository.name", "recipe_id", "raw_status", "error"])
      .execute();
    const of = (name: string, recipeId: string) => rows.find((row) => row.name === name && row.recipe_id === recipeId);
    // The provider's failure is recorded as such, after the retries, on the recipes that needed content...
    expect(of("repo-03", "slow-check")).toMatchObject({ raw_status: "error", error: { kind: "provider" } });
    expect(of("repo-03", "slow-check")?.error?.message).toContain("repo-03");
    // ...while the recipe that reads only settings was evaluated all the same.
    expect(of("repo-03", "is-private")).toMatchObject({ raw_status: "pass" });
    const job = await installation.db
      .selectFrom("job")
      .select(["status", "attempts", "last_error"])
      .where("run_id", "=", run.id)
      .where("status", "=", "dead")
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({ status: "dead", attempts: 2 });

    // The broken recipe was stopped once it had erred on five evaluations; the rest of the
    // estate never ran it, and nothing else was suspended — provider errors do not count.
    const thrown = rows.filter((row) => row.recipe_id === "always-throws");
    expect(thrown.length).toBeGreaterThanOrEqual(5);
    expect(thrown.length).toBeLessThan(14);
    expect(thrown.every((row) => row.raw_status === "error" && row.error?.kind === "exception")).toBe(true);
    expect(rows.filter((row) => row.recipe_id === "is-private").length).toBe(14);
    expect(installation.logs.some((line) => String(line.message).startsWith("recipe suspended") && line.recipe === "always-throws")).toBe(
      true,
    );
    expect(health.errors).toEqual({ exception: thrown.length, provider: 1 });
  }, 120_000);

  test("when the provider's rate limit runs out, jobs wait for it instead of failing, and the limit is never exceeded", async () => {
    const fake = new FakeGitHub({ owner: "acme", rateLimit: { core: 30, graphql: 5000 }, rateWindowMs: 10_000 }).start();
    cleanup.push(() => fake.stop());
    generateEstate(fake, 45);
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(1),
    });
    const telemetry = createTelemetry({ metrics: true, role: "all", version: "0.0.0-test" });
    installation = await testInstallation({
      control,
      kit: (db) =>
        githubKit({
          credentials: { kind: "token", token: "fake-personal-token" },
          apiUrl: fake.url,
          onRateLimit: rateLimitReporter(db),
          observe: providerObserver(telemetry),
        }),
      workers: 2,
      worker: { concurrency: 3 },
      telemetry,
    });
    collectInstallation(telemetry, installation.db, () => (installation as TestInstallation).scheduler.leading, 0);
    const run = await installation.run();
    expect(run.status).toBe("completed");
    const health = run.health as { repositories: Record<string, number>; errors: object; apiCalls: Record<string, Record<string, number>> };
    // 45 generated repositories, none of them archived or a fork at this size.
    expect(health.repositories).toMatchObject({ planned: 45, evaluated: 45, failed: 0 });
    expect(health.errors).toEqual({});
    // More archives than one window allows were downloaded, so the run waited at least once...
    expect(fake.requests["rest.tarball"]).toBe(45);
    expect(installation.logs.some((line) => String(line.message).startsWith("rate limit reached"))).toBe(true);
    // ...and the provider never had to refuse a request.
    expect(fake.requests.rate_limited ?? 0).toBe(0);
    const connection = await installation.db
      .selectFrom("connection")
      .select(["rate_limits", "paused_until"])
      .where("id", "=", "main")
      .executeTakeFirstOrThrow();
    expect(connection.rate_limits.core).toMatchObject({ limit: 30 });
    expect(connection.paused_until).not.toBeNull();
    expect(health.apiCalls.main?.["content.archive"]).toBe(45);

    // The wait is counted, by whose limit it was; and the budget can be read, and alerted on.
    const page = parseMetrics(await telemetry.registry.render());
    expect(page.value("lr_provider_wait_seconds_total", { connection: "main", reason: "budget" })).toBeGreaterThan(1);
    expect(page.value("lr_jobs_put_back_total", { reason: "budget" })).toBeGreaterThan(0);
    expect(page.value("lr_jobs_ended_total", { outcome: "completed" })).toBe(45);
    expect(page.value("lr_provider_requests_total", { connection: "main", kind: "content.archive" })).toBe(45);
    expect(page.value("lr_provider_budget_limit", { connection: "main", resource: "core" })).toBe(30);
    expect(page.value("lr_provider_budget_remaining", { connection: "main", resource: "core" })).toBeLessThan(30);
    expect(page.value("lr_provider_budget_reset_timestamp_seconds", { connection: "main", resource: "core" })).toBeGreaterThan(
      Date.now() / 1000 - 60,
    );
  }, 180_000);
});

describe("pacing", () => {
  test("no minute sees more than a quarter over the budget, however the requests arrive", () => {
    let now = 1_000_000;
    const pacer = new Pacer(700, () => now);
    const granted: number[] = [];
    // Ten minutes of a crowd of workers asking as fast as they can, 6 points a time.
    for (; now < 1_000_000 + 600_000; now += 20) if (pacer.take("main", 6) === undefined) granted.push(now);
    let worst = 0;
    for (let start = 0, end = 0; end < granted.length; end++) {
      while ((granted[end] as number) - (granted[start] as number) >= 60_000) start++;
      worst = Math.max(worst, (end - start + 1) * 6);
    }
    expect(worst).toBeLessThanOrEqual(700 * 1.25);
    expect(worst).toBeLessThan(900); // GitHub's secondary limit
    // The budget is used, not merely respected: ten minutes grant close to ten budgets.
    expect(granted.length * 6).toBeGreaterThan(700 * 10 * 0.95);
    // A refusal says when to come back, and coming back then succeeds.
    const wait = new Pacer(60, () => now);
    expect(wait.take("main", 15)).toBeUndefined();
    const until = wait.take("main", 15) as Date;
    expect(until.getTime() - now).toBe(15_000);
    now = until.getTime();
    expect(wait.take("main", 15)).toBeUndefined();
    // Connections do not share a budget, and 0 means no pacing.
    expect(wait.take("other", 15)).toBeUndefined();
    expect(new Pacer(0).take("main", 1_000_000)).toBeUndefined();
  });

  test("a run larger than the budget is slowed down, not failed, and every token is accounted for", async () => {
    const keys = appKeys();
    const fake = new FakeGitHub({ owner: "acme", appPublicKey: keys.publicKey }).start();
    cleanup.push(() => fake.stop());
    generateEstate(fake, 12);
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(1),
    });
    let kit: ReturnType<typeof githubKit> | undefined;
    // The pacer's clock stands still until it is let go. A budget is earned back as time
    // passes, so what a run leaves of it depends on how long the machine took over the run —
    // and on a slow enough machine the next run would find the budget whole, and wait for nothing.
    let stoodAt: number | undefined = Date.now();
    let behind = 0;
    const letGo = () => {
      behind = Date.now() - (stoodAt as number);
      stoodAt = undefined;
    };
    const paced = createTelemetry({ metrics: true, role: "all", version: "0.0.0-test" });
    const waitedSeconds = async () =>
      parseMetrics(await paced.registry.render()).value("lr_provider_wait_seconds_total", { connection: "main", reason: "pace" }) ?? 0;
    // 300 points a minute: 75 at once, then 5 a second. A repository costs 6 with an App.
    const pacer = new Pacer(300, () => stoodAt ?? Date.now() - behind);
    installation = await testInstallation({
      control,
      kit: (db) => {
        kit = githubKit({
          credentials: { kind: "app", appId: "7", privateKey: keys.privateKey },
          apiUrl: fake.url,
          onRateLimit: rateLimitReporter(db),
        });
        return kit;
      },
      broker: { tokenFor: (job) => issueToken((installation as TestInstallation).db, kit as ReturnType<typeof githubKit>, job, pacer) },
      workers: 2,
      worker: { concurrency: 4 },
      telemetry: paced,
    });
    const waited = () =>
      (installation as TestInstallation).logs.some((line) =>
        String(line.message).startsWith("the connection's budget for this minute is spent"),
      );
    const run = await installation.run();
    expect(run.status).toBe("completed");
    const health = run.health as { repositories: Record<string, number>; errors: object };
    expect(health.repositories).toMatchObject({ planned: 12, evaluated: 12, failed: 0 });
    expect(health.errors).toEqual({});
    // 12 repositories are 72 points: 75 were there at the start, so nothing had to wait...
    // One token per repository, and the installation's own, which the inventory was read with.
    expect(fake.requests["app.token"]).toBe(1 + 12);
    expect(waited()).toBe(false);
    expect(await waitedSeconds()).toBe(0);

    // ...and a second helping finds 3 points left, and waits for the rest as it is earned.
    for (let index = 0; index < 12; index++) fake.push(`service-${String(index).padStart(5, "0")}`, { "CHANGES.md": "more\n" });
    letGo();
    const started = Date.now();
    const second = await installation.run();
    expect(second.status).toBe("completed");
    expect((second.health as typeof health).repositories).toMatchObject({ planned: 12, evaluated: 12, failed: 0 });
    expect((second.health as typeof health).errors).toEqual({});
    expect(fake.requests["app.token"]).toBe(1 + 24);
    expect(waited()).toBe(true);
    // 72 points, 3 of them there and 5 a second after: 13.8 seconds at the least.
    expect(Date.now() - started).toBeGreaterThan(13_000);
    // The seconds jobs were held back for the installation's own pace are counted as that, and not as the provider's budget.
    expect(await waitedSeconds()).toBeGreaterThan(1);
    const page = parseMetrics(await paced.registry.render());
    expect(page.value("lr_jobs_put_back_total", { reason: "pace" })).toBeGreaterThan(0);
    expect(page.sum("lr_provider_wait_seconds_total", { reason: "budget" })).toBe(0);
  }, 180_000);
});

describe("the token broker", () => {
  test("a worker gets the token of the repository of the job it holds, and of no other", async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(400),
    });
    const provider = estate(2);
    const kit = providerKit({ main: provider });
    let brokerUrl = "";
    // The worker has no provider credentials: it asks the scheduler's endpoint, over HTTP.
    const broker = httpBroker("http://placeholder", INTERNAL_TOKEN, ((_input: unknown, init?: RequestInit) =>
      fetch(`${brokerUrl}/internal/v1/token`, init)) as typeof fetch);
    installation = await testInstallation({ control, kit, broker, workers: 1, worker: { concurrency: 1 } });
    const app = createApp({ db: installation.db, log: installation.log, broker: { kit, internalToken: INTERNAL_TOKEN } });
    const http = app.serve({ hostname: "127.0.0.1", port: 0 });
    cleanup.push(() => http.stop(true));
    brokerUrl = `http://127.0.0.1:${http.port}`;

    const run = await createRun(installation.db, { kind: "incremental", trigger: "api" });
    const driver = drive(installation);
    const active = await until(async () =>
      installation?.db
        .selectFrom("job")
        .select(["id", "worker_id"])
        .where("run_id", "=", run.id)
        .where("status", "=", "active")
        .executeTakeFirst(),
    );
    const ask = (body: unknown, token = INTERNAL_TOKEN) =>
      fetch(`${brokerUrl}/internal/v1/token`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    expect((await ask({ jobId: active.id, workerId: active.worker_id }, "wrong-secret-wrong-secret")).status).toBe(401);
    expect((await ask({ jobId: active.id, workerId: "someone-else" })).status).toBe(403);
    expect((await ask({ jobId: 999_999, workerId: active.worker_id })).status).toBe(403);
    expect((await ask({ repository: "acme/repo-01" })).status).toBe(400);
    const direct = httpBroker(brokerUrl, INTERNAL_TOKEN);
    await expect(direct.tokenFor({ id: active.id, workerId: "someone-else" })).rejects.toBeInstanceOf(BrokerRefusedError);
    // The API is not served by this app, and the broker is not reachable with an API token.
    expect((await fetch(`${brokerUrl}/api/v1/status`)).status).toBe(404);

    const finished = await finishedRun(installation, run.id);
    await driver.stop();
    expect(finished.status).toBe("completed");
    expect((finished.health as { repositories: object }).repositories).toMatchObject({ evaluated: 2, failed: 0 });
    // A finished job no longer entitles anyone to a token.
    expect((await ask({ jobId: active.id, workerId: active.worker_id })).status).toBe(403);
    expect(JSON.stringify(installation.logs)).not.toContain("memory-token:");
  }, 120_000);

  test("a worker's broker keeps asking while no scheduler answers, and gives up only after its wait", async () => {
    const answers: Array<() => Response> = [
      () => {
        throw new Error("ECONNREFUSED");
      },
      () => new Response("no upstream", { status: 503 }),
      () => Response.json({ token: "t-1", expiresAt: "2030-01-01T00:00:00.000Z" }),
    ];
    let clock = 0;
    const slept: number[] = [];
    const options = {
      waitMs: 10_000,
      now: () => clock,
      sleep: async (ms: number) => {
        slept.push(ms);
        clock += ms;
      },
    };
    let asked = 0;
    const patient = httpBroker(
      "http://scheduler:8080",
      INTERNAL_TOKEN,
      (async () => (answers[asked++] as () => Response)()) as never,
      options,
    );
    expect(await patient.tokenFor({ id: 1, workerId: "w" })).toEqual({ token: "t-1", expiresAt: "2030-01-01T00:00:00.000Z" });
    expect(asked).toBe(3);
    expect(slept).toEqual([500, 1_000]);

    // Nobody ever answers: it asks for as long as it was told to wait, and no longer.
    clock = 0;
    slept.length = 0;
    asked = 0;
    const alone = httpBroker(
      "http://scheduler:8080",
      INTERNAL_TOKEN,
      (async () => {
        asked++;
        throw new Error("ECONNREFUSED");
      }) as never,
      options,
    );
    const failure = await alone.tokenFor({ id: 1, workerId: "w" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BrokerUnreachableError);
    expect((failure as Error).message).toBe(
      "The scheduler at http://scheduler:8080 did not answer a request for a token for 10 s: ECONNREFUSED",
    );
    expect(slept).toEqual([500, 1_000, 2_000, 4_000, 2_500]);
    expect(asked).toBe(6);

    // An answer that is a refusal is an answer: it is not asked again.
    asked = 0;
    const refused = httpBroker(
      "http://scheduler:8080",
      INTERNAL_TOKEN,
      (async () => {
        asked++;
        return Response.json({ error: { message: "not yours" } }, { status: 403 });
      }) as never,
      options,
    );
    await expect(refused.tokenFor({ id: 1, workerId: "w" })).rejects.toBeInstanceOf(BrokerRefusedError);
    expect(asked).toBe(1);

    // A worker that is leaving does not wait.
    const leaving = new AbortController();
    leaving.abort();
    asked = 0;
    const gone = await alone.tokenFor({ id: 1, workerId: "w", signal: leaving.signal }).catch((error: unknown) => error);
    expect(gone).toBeInstanceOf(BrokerUnreachableError);
    expect(asked).toBe(1);
  });

  test("a scheduler that is away costs a job none of its attempts", async () => {
    control = await writeControlRepo({
      // One attempt: a job that spent it on the scheduler's absence would be given up.
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\nexecution:\n  maxAttempts: 1\n"),
      "recipes/slow-check.ts": slow(10),
    });
    const provider = estate(4);
    const kit = providerKit({ main: provider });
    let brokerUrl = "";
    let refusedConnections = 0;
    const backAt = Date.now() + 2_500;
    const broker = httpBroker(
      "http://placeholder",
      INTERNAL_TOKEN,
      ((_input: unknown, init?: RequestInit) => {
        if (Date.now() < backAt) {
          refusedConnections++;
          return Promise.reject(new Error("ECONNREFUSED"));
        }
        return fetch(`${brokerUrl}/internal/v1/token`, init);
      }) as typeof fetch,
      // It gives up quickly, so that jobs are put back and taken again while the scheduler is away.
      { waitMs: 300 },
    );
    installation = await testInstallation({ control, kit, broker, workers: 2, worker: { concurrency: 1, schedulerRetryMs: 200 } });
    const app = createApp({ db: installation.db, log: installation.log, broker: { kit, internalToken: INTERNAL_TOKEN } });
    const http = app.serve({ hostname: "127.0.0.1", port: 0 });
    cleanup.push(() => http.stop(true));
    brokerUrl = `http://127.0.0.1:${http.port}`;

    const run = await createRun(installation.db, { kind: "incremental", trigger: "api" });
    const driver = drive(installation);
    const finished = await finishedRun(installation, run.id);
    await driver.stop();

    expect(refusedConnections).toBeGreaterThan(2);
    expect(finished.status).toBe("completed");
    expect((finished.health as { repositories: object }).repositories).toMatchObject({ evaluated: 4, failed: 0 });
    expect((finished.health as { errors: object }).errors).toEqual({});
    const jobs = await installation.db.selectFrom("job").select(["status", "attempts"]).where("run_id", "=", run.id).execute();
    expect(jobs.every((job) => job.status === "done" && job.attempts === 1)).toBe(true);
    expect(installation.logs.some((line) => line.message === "the scheduler could not be reached for a token; the job waits")).toBe(true);
    expect(installation.logs.some((line) => String(line.message).includes("given up"))).toBe(false);
  }, 120_000);
});
