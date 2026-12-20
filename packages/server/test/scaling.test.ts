import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { MemoryProvider } from "@lanterna-rubra/core";
import {
  claimFix,
  claimJob,
  completeJob,
  createFixAttempt,
  createRun,
  fixesWanted,
  getRun,
  jobsWanted,
  type RunRow,
} from "@lanterna-rubra/store";
import { sql } from "kysely";

import { collectInstallation } from "../src/installation-metrics.ts";
import { createTelemetry } from "../src/telemetry/index.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, writeControlRepo } from "../src/testing.ts";
import { parseMetrics } from "./metrics-page.ts";
import { until } from "./support.ts";
import { cleanup, code, described, ready } from "./world.ts";

const slow = (ms: number) => `export default {
  id: "slow-check", version: "1.0.0", title: "Slow check", description: "Takes a while.", severity: "low", inputs: ["content"],
  async check(ctx) {
    await new Promise((resolve) => setTimeout(resolve, ${ms}));
    return (await ctx.files.exists("README.md")) ? { status: "pass" } : { status: "fail", message: "No README" };
  },
};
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
afterEach(async () => {
  await cleanup();
  await installation?.close();
  installation = undefined;
  if (control) await rm(control, { recursive: true, force: true });
});

/** Keep the scheduler working in the background. */
function drive(target: TestInstallation) {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      await target.scheduler.tick().catch(() => {});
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
const finishedRun = (target: TestInstallation, runId: number) =>
  until(async () => {
    const run = await getRun(target.db, runId);
    return run?.status === "completed" || run?.status === "failed" ? (run as RunRow) : undefined;
  }, 90_000);

describe("what a number of workers is scaled on", () => {
  test("counts what a worker holds or could take now, and nothing that only waits", async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(10),
    });
    // No worker: the queue stays as the test leaves it.
    installation = await testInstallation({ control, kit: providerKit({ main: estate(6) }), workers: 0 });
    const { db } = installation;
    const wanted = async () => (await jobsWanted(db)) + (await fixesWanted(db));
    const pause = (until: Date | null) => db.updateTable("connection").set({ paused_until: until }).where("id", "=", "main").execute();
    const later = new Date(Date.now() + 3_600_000);

    // Between runs there is nothing to do.
    expect(await wanted()).toBe(0);

    const run = await createRun(db, { kind: "incremental", trigger: "api" });
    const driver = drive(installation);
    await until(async () => (await jobsWanted(db)) === 6);
    const jobs = await db.selectFrom("job").select("id").where("run_id", "=", run.id).orderBy("id").execute();
    const [resting, held] = jobs.map((job) => job.id) as [number, number];

    // A job that rests — for a budget that resets in an hour, say — is not work yet.
    await db.updateTable("job").set({ available_at: later }).where("id", "=", resting).execute();
    expect(await wanted()).toBe(5);

    // A paused connection: its jobs need its content, and no worker would be given one.
    await pause(later);
    expect(await wanted()).toBe(0);
    expect(await claimJob(db, "nobody", 60_000)).toBeUndefined();
    await pause(null);
    expect(await wanted()).toBe(5);

    // A job in a worker's hands is work, though it is no longer waiting.
    await db
      .updateTable("job")
      .set({ status: "active", worker_id: "somebody", leased_until: later, attempts: 1 })
      .where("id", "=", held)
      .execute();
    expect(await wanted()).toBe(5);
    await pause(later);
    expect(await wanted()).toBe(1);
    // Its worker is gone and its lease ran out: it waits to be taken again — which, here, it cannot be.
    await db
      .updateTable("job")
      .set({ leased_until: new Date(Date.now() - 1_000) })
      .where("id", "=", held)
      .execute();
    expect(await wanted()).toBe(0);
    await pause(null);
    expect(await wanted()).toBe(5);

    // A fix can wait for a worker outside any run — and one that nobody released yet does not.
    const repositories = await db.selectFrom("repository").select("id").orderBy("id").limit(2).execute();
    const [first, second] = repositories.map((repository) => repository.id) as [number, number];
    const fix = { recipeId: "slow-check", connectionId: "main", requestedBy: "somebody", origin: "person" as const };
    const due = await createFixAttempt(db, { ...fix, repositoryId: first, available: true });
    await createFixAttempt(db, { ...fix, repositoryId: second });
    expect(await fixesWanted(db)).toBe(1);
    expect(await wanted()).toBe(6);

    // The scheduler that leads says the same number.
    const telemetry = createTelemetry({ metrics: true, role: "scheduler", version: "0.0.0-test" });
    collectInstallation(telemetry, db, () => true, 0);
    expect(parseMetrics(await telemetry.registry.render()).value("lr_worker_slots_wanted")).toBe(6);

    // A fix being generated is held, as a job is; one that ended is nobody's work.
    expect((await claimFix(db, "somebody", 60_000))?.id).toBe(due.id);
    expect(await fixesWanted(db)).toBe(1);
    await sql`update fix_attempt set state = 'failed', ended_at = now() where id = ${due.id}`.execute(db);
    expect(await fixesWanted(db)).toBe(0);
    expect(await claimFix(db, "somebody", 60_000)).toBeUndefined();

    // The count and a claim agree to the end: while it says there is work a worker is given a
    // job, and when a worker is given none it said so.
    await db.updateTable("job").set({ available_at: new Date() }).where("id", "=", resting).execute();
    let taken = 0;
    for (;;) {
      const before = await jobsWanted(db);
      const job = await claimJob(db, "a-worker", 60_000);
      if (!job) {
        expect(before).toBe(0);
        break;
      }
      expect(before).toBe(6 - taken);
      expect(await completeJob(db, job.id, "a-worker", { skipped: "by the test" })).toBe(true);
      taken++;
    }
    expect(taken).toBe(6);

    // The run ends, and nothing is wanted.
    const finished = await finishedRun(installation, run.id);
    await driver.stop();
    expect(finished.status).toBe("completed");
    expect(await jobsWanted(db)).toBe(0);
    expect(parseMetrics(await telemetry.registry.render()).value("lr_worker_slots_wanted")).toBe(0);
  }, 120_000);
});

describe("a worker that is given a time to stop in", () => {
  test("gives back what it could not finish, and the job keeps its attempt", async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(2_500),
    });
    const telemetry = createTelemetry({ metrics: true, role: "worker", version: "0.0.0-test" });
    installation = await testInstallation({ control, kit: providerKit({ main: estate(4) }), workers: 0, telemetry });
    const { db } = installation;
    const leaving = await installation.addWorker({ concurrency: 2, stopMs: 200 });
    const run = await createRun(db, { kind: "incremental", trigger: "api" });
    const driver = drive(installation);
    const heldByLeaving = () =>
      db
        .selectFrom("job")
        .select("id")
        .where("run_id", "=", run.id)
        .where("worker_id", "=", leaving.id)
        .where("status", "=", "active")
        .execute();
    await until(async () => (await heldByLeaving()).length === 2);
    const inHand = (await heldByLeaving()).map((job) => job.id);

    // The recipe takes two and a half seconds. The worker does not wait for it.
    const began = performance.now();
    await leaving.stop();
    expect(performance.now() - began).toBeLessThan(2_000);
    const back = await db.selectFrom("job").select(["status", "attempts", "worker_id"]).where("id", "in", inHand).execute();
    expect(back).toEqual(Array(2).fill({ status: "queued", attempts: 0, worker_id: null }));
    expect(await db.selectFrom("worker").select("id").where("id", "=", leaving.id).execute()).toEqual([]);
    const page = parseMetrics(await telemetry.registry.render());
    expect(page.value("lr_jobs_put_back_total", { reason: "stopping" })).toBe(2);
    expect(page.value("lr_jobs_ended_total", { outcome: "put_back" })).toBe(2);

    // Another worker takes them, as if they had never been in other hands.
    await installation.addWorker({ concurrency: 4 });
    const finished = await finishedRun(installation, run.id);
    await driver.stop();
    expect(finished.status).toBe("completed");
    expect((finished.health as { repositories: object }).repositories).toMatchObject({ planned: 4, evaluated: 4, failed: 0 });
    const jobs = await db.selectFrom("job").select(["status", "attempts"]).where("run_id", "=", run.id).execute();
    expect(jobs).toEqual(Array(4).fill({ status: "done", attempts: 1 }));
    const evaluations = await db
      .selectFrom("evaluation")
      .select(["repository_id", (eb) => eb.fn.countAll<number>().as("n")])
      .where("run_id", "=", run.id)
      .groupBy("repository_id")
      .execute();
    expect(evaluations.map((row) => Number(row.n))).toEqual(Array(4).fill(1));
  }, 120_000);

  test("finishes what it holds when that ends in time, as a worker without one does", async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/slow-check.ts": slow(300),
    });
    installation = await testInstallation({ control, kit: providerKit({ main: estate(6) }), workers: 0 });
    const { db } = installation;
    const leaving = await installation.addWorker({ concurrency: 2, stopMs: 30_000 });
    const run = await createRun(db, { kind: "incremental", trigger: "api" });
    const driver = drive(installation);
    await until(async () => leaving.completed >= 1);
    const began = performance.now();
    await leaving.stop();
    // It did not sit out its time, and left nothing behind.
    expect(performance.now() - began).toBeLessThan(10_000);
    expect(await db.selectFrom("job").select("id").where("worker_id", "=", leaving.id).where("status", "=", "active").execute()).toEqual(
      [],
    );
    const done = leaving.completed;
    await installation.addWorker({ concurrency: 4 });
    const finished = await finishedRun(installation, run.id);
    await driver.stop();
    expect(finished.status).toBe("completed");
    const jobs = await db.selectFrom("job").select(["status", "attempts"]).where("run_id", "=", run.id).execute();
    expect(jobs).toEqual(Array(6).fill({ status: "done", attempts: 1 }));
    expect(done).toBeGreaterThanOrEqual(1);
  }, 120_000);

  test("gives back a fix it was generating, and the fix keeps its attempt", async () => {
    const slowFix = `await new Promise((resolve) => setTimeout(resolve, 2500)); ctx.changes.write("FIXED-slow-fix", "x"); ${described}`;
    const w = await ready({ files: { "recipes/slow-fix.ts": code("slow-fix", slowFix) } });
    const { db } = w.installation;
    await (w.installation.workers[0] as TestInstallation["workers"][number]).stop();
    const leaving = await w.installation.addWorker({ stopMs: 200 });

    const asked = await w.propose("api", "slow-fix", { preview: true });
    expect(asked.status).toBe(202);
    const driver = drive(w.installation);
    const attempt = () =>
      db.selectFrom("fix_attempt").select(["state", "attempts", "worker_id"]).where("id", "=", asked.body.id).executeTakeFirstOrThrow();
    await until(async () => (await attempt()).worker_id === leaving.id);

    const began = performance.now();
    await leaving.stop();
    expect(performance.now() - began).toBeLessThan(2_000);
    expect(await attempt()).toEqual({ state: "requested", attempts: 0, worker_id: null });

    // Another worker generates it, on its first attempt.
    await w.installation.addWorker();
    await until(async () => (await attempt()).state === "dry_run");
    await driver.stop();
    await w.settle();
    expect(await attempt()).toMatchObject({ state: "dry_run", attempts: 1 });
  }, 120_000);
});
