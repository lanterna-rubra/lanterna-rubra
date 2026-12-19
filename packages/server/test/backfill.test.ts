/**
 * The history of an M1 installation, derived at the upgrade (M2 FND4, SNP3, UPG2, Z12).
 *
 * The check is against the truth: an installation runs for two weeks as M2, and what its runs
 * wrote — findings, and the snapshot of every day it ran — is kept. Then the database is put
 * in the state the migration leaves of an M1 database, where only the results and the log of
 * their changes exist, and the history is derived from that log. What is derived has to be what
 * the runs wrote.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { calendarDay, MemoryProvider } from "@lanterna-rubra/core";
import { sql } from "kysely";

import { silentLogger } from "../src/log.ts";
import { backfillHistory } from "../src/run/backfill.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, writeControlRepo } from "../src/testing.ts";

const recipe = (id: string, severity: string, file: string, extra = "") => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: ${id}, version: 1.0.0, title: ${id}, description: ${id}., severity: ${severity} }
spec:
${extra}  check:
    fileExists: ${file}
`;

const DAY = 86_400_000;
/** Noon, so that a day in this test is the same day in every time zone a machine may be set to. */
const noon = (daysAgo: number) => new Date(Math.floor(Date.now() / DAY) * DAY + DAY / 2 - daysAgo * DAY);

type Db = TestInstallation["db"];

/** What the tables of history hold, in a form two states of the database can be compared in. */
async function history(db: Db, days?: string[]) {
  const within = <T extends { day: string }>(rows: T[]) => (days ? rows.filter((row) => days.includes(row.day)) : rows);
  const names = new Map((await db.selectFrom("repository").select(["id", "name"]).execute()).map((row) => [row.id, row.name]));
  const findings = (await db.selectFrom("finding").selectAll().execute())
    .map((row) => ({
      repository: names.get(row.repository_id),
      recipe: row.recipe_id,
      enforcement: row.enforcement,
      regression: row.regression,
      opened: row.opened_at.toISOString(),
      closed: row.closed_at?.toISOString() ?? null,
      reason: row.close_reason,
    }))
    .sort((a, b) => `${a.repository} ${a.recipe} ${a.opened}`.localeCompare(`${b.repository} ${b.recipe} ${b.opened}`));
  const repositories = within(
    (await db.selectFrom("repo_score_daily").selectAll().execute()).map(({ repository_id, ...row }) => ({
      ...row,
      repository: names.get(repository_id),
    })),
  ).sort((a, b) => `${a.day} ${a.repository}`.localeCompare(`${b.day} ${b.repository}`));
  const rollups = within(await db.selectFrom("rollup_daily").selectAll().execute()).sort((a, b) =>
    `${a.day} ${a.dimension} ${a.value}`.localeCompare(`${b.day} ${b.dimension} ${b.value}`),
  );
  const recipes = within(await db.selectFrom("recipe_daily").selectAll().execute()).sort((a, b) =>
    `${a.day} ${a.recipe_id}`.localeCompare(`${b.day} ${b.recipe_id}`),
  );
  return { findings, repositories, rollups, recipes };
}

/** Put the database in the state migration 0002 leaves of an M1 database: results and their log, and nothing derived. */
async function asLeftByTheMigration(db: Db, keepFrom?: Date) {
  if (keepFrom === undefined) {
    await db.updateTable("result_state").set({ enforcement: null, weight: null, policy: null, exemption_id: null }).execute();
    for (const table of [
      "repository_score",
      "finding",
      "exemption",
      "repo_score_daily",
      "rollup_daily",
      "recipe_daily",
      "annotation",
    ] as const) {
      await db.deleteFrom(table).execute();
    }
    await sql`update run set stages = stages - 'resolve'`.execute(db);
    return;
  }
  // An installation that upgraded at `keepFrom`: its runs from then on derived what they found
  // open, and nothing of what had been closed before.
  const day = calendarDay(keepFrom);
  await db.deleteFrom("finding").where("closed_at", "<", keepFrom).execute();
  for (const table of ["repo_score_daily", "rollup_daily", "recipe_daily"] as const)
    await db.deleteFrom(table).where("day", "<", day).execute();
  await sql`update run set stages = stages - 'resolve' where started_at < ${keepFrom}`.execute(db);
}

describe("the history of an installation from before scores and findings", () => {
  let provider: MemoryProvider;
  let control: string;
  let installation: TestInstallation;
  let clock = noon(41);
  const ran: string[] = [];

  const run = async (daysAgo: number) => {
    clock = noon(daysAgo);
    expect((await installation.run()).status).toBe("completed");
    ran.push(calendarDay(clock));
  };

  beforeAll(async () => {
    provider = new MemoryProvider("acme", {
      repositories: [
        { name: "good", files: { "README.md": "# good", LICENSE: "MIT", "SECURITY.md": "x" }, properties: { team: "payments" } },
        { name: "plain", files: { "README.md": "# plain" }, properties: { team: "payments" } },
        { name: "bare", files: { "notes.txt": "x" }, properties: { team: "web" } },
        { name: "doomed", files: { "README.md": "# doomed" } },
      ],
    });
    // A control repo as M1 knew it: recipes, and no policies/ directory.
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\nrollups:\n  dimensions: [team]\n"),
      "recipes/readme.yml": recipe("readme", "medium", "README.md"),
      "recipes/license.yml": recipe("license", "high", "LICENSE"),
      "recipes/security.yml": recipe("security", "critical", "SECURITY.md"),
      "recipes/readme-first.yml": recipe("readme-first", "low", "README.md", "  dependsOn: [readme]\n"),
    });
    installation = await testInstallation({
      control,
      kit: providerKit({ main: provider }),
      scheduler: { now: () => clock },
      worker: { now: () => clock },
    });
    // Two weeks of an installation's life: a failure fixed, come back and fixed again; a
    // repository that catches up; one that is deleted with its failures open.
    await run(41);
    provider.push("plain", { LICENSE: "MIT" });
    await run(38);
    provider.push("plain", { LICENSE: null });
    provider.push("bare", { "README.md": "# bare" });
    await run(36);
    provider.push("plain", { LICENSE: "MIT" });
    provider.remove("doomed");
    await run(28);
    // The inventory stamps what it sees with the machine's clock; this installation lives in the past.
    await installation.db
      .updateTable("repository")
      .set({ deleted_at: noon(28) })
      .where("name", "=", "doomed")
      .execute();
  }, 180_000);
  afterAll(async () => {
    await installation?.close();
    if (control) await rm(control, { recursive: true, force: true });
  });

  test("FND4, SNP3: what is derived from the log of changes is what the runs of those days wrote", async () => {
    const db = installation.db;
    const truth = await history(db);
    // The truth is worth comparing with: something was fixed, came back, and went with its repository.
    expect(truth.findings.filter((row) => row.reason === "fixed").length).toBeGreaterThanOrEqual(3);
    expect(truth.findings.filter((row) => row.regression).map((row) => `${row.repository}/${row.recipe}`)).toEqual(["plain/license"]);
    expect(truth.findings.some((row) => row.reason === "out_of_scope")).toBe(true);
    expect(truth.findings.some((row) => row.closed === null)).toBe(true);
    expect([...new Set(truth.rollups.map((row) => row.day))]).toEqual(ran);

    await asLeftByTheMigration(db);
    const before = await db.selectFrom("result_transition").selectAll().orderBy("id").execute();
    clock = noon(0);

    // UPG2: stopped after every second piece of work, and taken up again, until it is done.
    let attempts = 0;
    let result: Awaited<ReturnType<typeof backfillHistory>> | undefined;
    while (result === undefined) {
      attempts++;
      let pieces = 0;
      try {
        result = await backfillHistory(db, {
          log: silentLogger,
          now: () => clock,
          batch: 1,
          checkpoint: () => {
            if (++pieces === 2 && attempts < 200) throw new Error("stopped");
          },
        });
      } catch (error) {
        expect((error as Error).message).toBe("stopped");
        const row = await db.selectFrom("backfill").selectAll().executeTakeFirstOrThrow();
        expect(row.finished_at).toBeNull();
      }
    }
    expect(attempts).toBeGreaterThan(20);
    const first = calendarDay(noon(41));
    const last = calendarDay(noon(1));
    expect(result).toEqual({
      outcome: "done",
      repositories: 4,
      findings: truth.findings.length,
      days: 41,
      // Three repositories on each of 41 days, and the one that was deleted on the 13 days it had.
      repositoryDays: 3 * 41 + 13,
      firstDay: first,
      lastDay: last,
    });

    // The findings, each with when it opened, when and why it closed, and whether it was a regression.
    const derived = await history(db);
    expect(derived.findings).toEqual(truth.findings);
    // The snapshot of every day a run wrote one: scores, roll-ups by team, recipes — and their figures.
    const sameDays = await history(db, ran);
    expect(sameDays.repositories).toEqual(truth.repositories);
    expect(sameDays.rollups).toEqual(truth.rollups);
    expect(sameDays.recipes).toEqual(truth.recipes);

    // And the days on which nothing ran, which M2 would have had a nightly run for: every day
    // up to yesterday, each carrying what was true at its end.
    const days = [...new Set(derived.rollups.map((row) => row.day))];
    expect(days.length).toBe(41);
    expect([days[0], days.at(-1)]).toEqual([first, last]);
    const of = (day: string, repository: string) => derived.repositories.find((row) => row.day === day && row.repository === repository);
    const quiet = calendarDay(noon(40));
    expect(of(quiet, "plain")).toMatchObject({ score: of(first, "plain")?.score, grade: of(first, "plain")?.grade });
    expect(of(quiet, "plain")?.metrics).toMatchObject({ open: 2, opened: 0, fixed: 0, ages: [2, 0, 0, 0] });
    expect(of(first, "plain")?.metrics).toMatchObject({ open: 2, opened: 2 });
    // A finding grows old on the days nobody looks.
    expect(of(last, "bare")?.metrics).toMatchObject({ open: 2, ages: [0, 0, 2, 0] });
    // The deleted repository has no day from the one it went on.
    expect(derived.repositories.filter((row) => row.repository === "doomed").at(-1)?.day).toBe(calendarDay(noon(29)));

    // One history, told two ways: by repository and by recipe, the open findings of a day are the same findings.
    for (const day of days) {
      const all = derived.rollups.find((row) => row.day === day && row.dimension === "all");
      const byRecipe = derived.recipes.filter((row) => row.day === day);
      const sum = (field: "open" | "opened" | "fixed" | "regressions"): number | undefined =>
        byRecipe.reduce((total, row) => total + row.metrics[field], 0);
      expect([day, sum("open"), sum("opened"), sum("fixed"), sum("regressions")]).toEqual([
        day,
        all?.metrics.open,
        all?.metrics.opened,
        all?.metrics.fixed,
        all?.metrics.regressions,
      ]);
    }

    // Nothing of what M1 recorded was touched.
    expect(await db.selectFrom("result_transition").selectAll().orderBy("id").execute()).toEqual(before);

    // Done once: asked again, it says so and changes nothing.
    const again = await backfillHistory(db, { log: silentLogger, now: () => clock });
    expect(again).toEqual({ ...(result as NonNullable<typeof result>), outcome: "already" });
    expect(await history(db)).toEqual(derived);
  }, 120_000);

  test("Z12: the first run after the upgrade continues that history: nothing opens twice, and today joins the days before", async () => {
    const db = installation.db;
    const before = await history(db);
    const run = await installation.run();
    expect(run.status).toBe("completed");
    const health = run.health as { findings: Record<string, number>; pairs: Record<string, number> };
    // The failures that were open are the findings that are open: none is opened again, none counts as new.
    expect(health.findings).toEqual({ opened: 0, closed: 0, regressions: 0 });
    expect(health.pairs.stale).toBe(0);
    const after = await history(db);
    expect(after.findings).toEqual(before.findings);
    const today = calendarDay(clock);
    expect([...new Set(after.rollups.map((row) => row.day))].length).toBe(42);
    const all = (day: string) => after.rollups.find((row) => row.day === day && row.dimension === "all");
    // Yesterday was derived and today was run: the same repositories, the same score, a day older.
    expect(all(today)).toMatchObject({ score: all(calendarDay(noon(1)))?.score, repositories: 3 });
    expect(all(today)?.metrics).toMatchObject({ open: all(calendarDay(noon(1)))?.metrics.open, opened: 0 });
    expect(after.repositories.filter((row) => row.day !== today)).toEqual(before.repositories);
  }, 60_000);
});

describe("an installation with no history from before, or with some of it already", () => {
  let provider: MemoryProvider;
  let control: string;
  let installation: TestInstallation;
  let clock = noon(10);

  beforeAll(async () => {
    provider = new MemoryProvider("acme", {
      repositories: [
        { name: "one", files: { "README.md": "# one" } },
        { name: "two", files: { "notes.txt": "x" } },
      ],
    });
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/readme.yml": recipe("readme", "medium", "README.md"),
      "recipes/license.yml": recipe("license", "high", "LICENSE"),
    });
    installation = await testInstallation({
      control,
      kit: providerKit({ main: provider }),
      scheduler: { now: () => clock },
      worker: { now: () => clock },
    });
  }, 120_000);
  afterAll(async () => {
    await installation?.close();
    if (control) await rm(control, { recursive: true, force: true });
  });

  test("UPG2: a new installation has nothing to derive, and is not asked twice", async () => {
    const db = installation.db;
    expect((await backfillHistory(db, { log: silentLogger, now: () => clock })).outcome).toBe("nothing");
    expect((await backfillHistory(db, { log: silentLogger, now: () => clock })).outcome).toBe("already");
    expect(await history(db)).toEqual({ findings: [], repositories: [], rollups: [], recipes: [] });
    await db.deleteFrom("backfill").execute();
  });

  test("UPG2: where runs have derived since the upgrade, only the time before them is filled in, and what they wrote stays", async () => {
    const db = installation.db;
    for (const [daysAgo, change] of [
      [10, () => undefined],
      [8, () => provider.push("two", { "README.md": "# two" })],
      [6, () => provider.push("one", { LICENSE: "MIT" })],
      [4, () => provider.push("two", { LICENSE: "MIT" })],
    ] as const) {
      clock = noon(daysAgo);
      change();
      expect((await installation.run()).status).toBe("completed");
    }
    const truth = await history(db);
    // The upgrade was six days ago: the runs of that day and after it are the installation's own.
    const upgraded = noon(6);
    await asLeftByTheMigration(db, new Date(upgraded.getTime() - 1000));
    const kept = await history(db);
    expect(kept.findings.length).toBeLessThan(truth.findings.length);
    expect([...new Set(kept.rollups.map((row) => row.day))]).toEqual([calendarDay(noon(6)), calendarDay(noon(4))]);

    clock = noon(0);
    // Three processes started together — replicas, or `migrate` run twice — derive it once.
    const results = await Promise.all([1, 2, 3].map(() => backfillHistory(db, { log: silentLogger, now: () => clock })));
    expect(results.map((each) => each.outcome).sort()).toEqual(["already", "already", "done"]);
    const result = results.find((each) => each.outcome === "done");
    expect(result).toMatchObject({ outcome: "done", firstDay: calendarDay(noon(10)), lastDay: calendarDay(noon(7)), days: 4 });
    const derived = await history(db);
    // The finding that was fixed before the upgrade is back; those the runs wrote are as they were.
    expect(derived.findings).toEqual(truth.findings);
    const ranDays = [10, 8, 6, 4].map((daysAgo) => calendarDay(noon(daysAgo)));
    const onRunDays = await history(db, ranDays);
    expect(onRunDays.repositories).toEqual(truth.repositories);
    expect(onRunDays.rollups).toEqual(truth.rollups);
    expect(onRunDays.recipes).toEqual(truth.recipes);
    // Days before the upgrade are whole; the days since are only those a run wrote.
    expect([...new Set(derived.rollups.map((row) => row.day))]).toEqual([10, 9, 8, 7, 6, 4].map((daysAgo) => calendarDay(noon(daysAgo))));
  }, 120_000);
});
