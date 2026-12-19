import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { MemoryProvider } from "@lanterna-rubra/core";
import { createRun } from "@lanterna-rubra/store";

import { lastDue, Scheduler } from "../src/run/scheduler.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";

const RECIPE = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: has-readme, version: 1.0.0, title: Has a README, description: README., severity: low }
spec:
  check:
    fileExists: README.md
`;
const DAY = 86_400_000;

describe("lastDue", () => {
  const schedule = (cron: string, timezone = "UTC") => ({ cron, timezone, fullRunEveryDays: 7 });
  test("is the most recent moment the schedule fired, in the schedule's time zone", () => {
    expect(lastDue(schedule("0 1 * * *"), new Date("2026-12-16T12:00:00Z"))?.toISOString()).toBe("2026-12-16T01:00:00.000Z");
    expect(lastDue(schedule("0 1 * * *"), new Date("2026-12-16T00:59:59Z"))?.toISOString()).toBe("2026-12-15T01:00:00.000Z");
    expect(lastDue(schedule("0 1 * * *"), new Date("2026-12-16T01:00:00Z"))?.toISOString()).toBe("2026-12-16T01:00:00.000Z");
    // 01:00 in Jerusalem is 23:00 UTC the day before, in winter.
    expect(lastDue(schedule("0 1 * * *", "Asia/Jerusalem"), new Date("2026-12-16T12:00:00Z"))?.toISOString()).toBe(
      "2026-12-15T23:00:00.000Z",
    );
    expect(lastDue(schedule("30 2 * * 1"), new Date("2026-12-16T12:00:00Z"))?.toISOString()).toBe("2026-12-14T02:30:00.000Z");
  });
});

describe("the schedule", () => {
  let installation: TestInstallation;
  let control: string;
  let clock: Date;
  const runs = () =>
    installation.db.selectFrom("run").select(["id", "kind", "status", "trigger", "scheduled_for", "error"]).orderBy("id").execute();
  /** Tick until there is nothing left to do. */
  const settle = async (scheduler = installation.scheduler) => {
    for (let rounds = 0; rounds < 50; rounds++) if ((await scheduler.tick()) !== "ran") return;
    throw new Error("the scheduler never became idle");
  };

  beforeAll(async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml(
        'catalog:\n  standard: false\nschedule:\n  cron: "0 1 * * *"\n  timezone: UTC\n  fullRunEveryDays: 7\n',
      ),
      "recipes/has-readme.yml": RECIPE,
    });
    const provider = new MemoryProvider("acme", { repositories: [{ name: "one", files: { "README.md": "# one" } }] });
    // Tomorrow noon, so that every scheduled moment below lies after the installation's first run.
    clock = new Date(Math.floor(Date.now() / DAY) * DAY + DAY + DAY / 2);
    installation = await testInstallation({
      control,
      kit: providerKit({ main: provider }),
      scheduler: { now: () => clock, retryMs: 60_000 },
    });
  }, 120_000);
  afterAll(async () => {
    await installation.close();
    await rm(control, { recursive: true, force: true });
  });

  test("a new installation starts its first run without waiting for the schedule", async () => {
    await settle();
    expect(await runs()).toMatchObject([{ kind: "full", status: "completed", trigger: "startup", scheduled_for: null }]);
  }, 60_000);

  test("nothing is due before the next scheduled moment", async () => {
    clock = new Date(clock.getTime() + 6 * 3_600_000);
    await settle();
    expect((await runs()).length).toBe(1);
  });

  test("the nightly run is created once, when it is due, and is incremental", async () => {
    clock = new Date(clock.getTime() + DAY);
    const due = lastDue({ cron: "0 1 * * *", timezone: "UTC", fullRunEveryDays: 7 }, clock) as Date;
    // Two schedulers notice at the same moment; the lease and the database see to it that one run exists.
    const other = new Scheduler(installation.deps, { now: () => clock });
    const outcomes = await Promise.all([installation.scheduler.tick(), other.tick()]);
    expect(outcomes.sort()).toEqual(["ran", "standby"]);
    await settle();
    expect((await runs()).slice(1)).toMatchObject([{ kind: "incremental", status: "completed", trigger: "schedule", scheduled_for: due }]);
  }, 60_000);

  test("a run that is due while another is waiting or in progress is skipped, and the skip is recorded", async () => {
    await createRun(installation.db, { kind: "full", trigger: "api", requestedBy: "ops" });
    clock = new Date(clock.getTime() + DAY);
    await settle();
    const all = await runs();
    expect(all.slice(2)).toMatchObject([
      { kind: "full", status: "completed", trigger: "api" },
      { status: "skipped", trigger: "schedule", error: "A run was still in progress when this one was due" },
    ]);
    expect(installation.logs.some((line) => line.level === "warn" && String(line.message).startsWith("scheduled run skipped"))).toBe(true);
    // The skipped moment is not made up for later.
    await settle();
    expect((await runs()).length).toBe(4);
  }, 60_000);

  test("a scheduled run ignores fingerprints once the last full run is a week old", async () => {
    for (let night = 0; night < 6; night++) {
      clock = new Date(clock.getTime() + DAY);
      await settle();
    }
    const scheduled = (await runs()).filter((run) => run.trigger === "schedule" && run.status === "completed");
    // The full run requested through the API counted: for a week after it, nights are incremental.
    expect(scheduled.map((run) => run.kind)).toEqual(Array(7).fill("incremental"));
    clock = new Date(clock.getTime() + DAY);
    await settle();
    expect((await runs()).at(-1)).toMatchObject({ kind: "full", trigger: "schedule", status: "completed" });
  }, 120_000);

  test("a change of schedule in the control repo is picked up by the run that builds it", async () => {
    await updateControlRepo(control, {
      "lanterna-rubra.yml": configYaml('catalog:\n  standard: false\nschedule:\n  cron: "0 */6 * * *"\n'),
    });
    clock = new Date(clock.getTime() + DAY);
    await settle();
    const before = (await runs()).length;
    clock = new Date(clock.getTime() + 6 * 3_600_000);
    await settle();
    expect((await runs()).length).toBe(before + 1);
  }, 60_000);
});

describe("a first run that fails", () => {
  test("is tried again after a while, and the installation comes up once the control repo is fixed", async () => {
    const control = await writeControlRepo({
      "lanterna-rubra.yml": "apiVersion: lanterna-rubra/v1\nkind: Config\nschedule:\n  cron: nonsense\n",
    });
    let clock = new Date();
    const provider = new MemoryProvider("acme", { repositories: [{ name: "one", files: {} }] });
    const installation = await testInstallation({
      control,
      kit: providerKit({ main: provider }),
      scheduler: { now: () => clock, retryMs: 60_000 },
    });
    try {
      await installation.scheduler.tick();
      await installation.scheduler.tick();
      const failed = await installation.db.selectFrom("run").select(["status", "stage", "error"]).execute();
      expect(failed).toMatchObject([{ status: "failed", stage: "catalog" }]);
      expect(failed[0]?.error).toStartWith('lanterna-rubra.yml schedule.cron: "nonsense" is not a cron expression: expected 5 ');

      await updateControlRepo(control, { "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n") });
      await installation.scheduler.tick();
      expect((await installation.db.selectFrom("run").select("id").execute()).length).toBe(1);
      clock = new Date(clock.getTime() + 61_000);
      for (let rounds = 0; rounds < 10 && (await installation.scheduler.tick()) === "ran"; rounds++);
      expect(await installation.db.selectFrom("run").select(["status", "trigger"]).orderBy("id").execute()).toEqual([
        { status: "failed", trigger: "startup" },
        { status: "completed", trigger: "startup" },
      ]);
    } finally {
      await installation.close();
      await rm(control, { recursive: true, force: true });
    }
  }, 60_000);
});
