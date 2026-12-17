/**
 * An installation of M1, upgraded (M2 Z12).
 *
 * What the migration to M2 leaves of an M1 database is known exactly: the new columns of every
 * result are empty, the new tables are empty, and the catalog version on record was built by an
 * engine that knew nothing of policies. That state is produced here from a real run, and the
 * first run of the new version is held to what the upgrade promises: nothing is lost, nothing
 * is evaluated that M1 would not have evaluated, and everything M2 adds is derived.
 *
 * The run here comes before the history of the days before the upgrade has been derived — as
 * when the roles are started without waiting for `migrate` — and the history is derived after
 * it. The usual order, and the derivation itself, are held by `backfill.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { calendarDay, MemoryProvider } from "@lanterna-rubra/core";
import { sql } from "kysely";

import { backfillHistory } from "../src/backfill.ts";
import { silentLogger } from "../src/log.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, writeControlRepo } from "../src/testing.ts";

const recipe = (id: string, severity: string, file: string, extra = "") => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: ${id}, version: 1.0.0, title: ${id}, description: ${id}., severity: ${severity} }
spec:
${extra}  check:
    fileExists: ${file}
`;

describe("an M1 installation, upgraded", () => {
  let provider: MemoryProvider;
  let control: string;
  let installation: TestInstallation;
  const installed = new Date(Date.now() - 40 * 86_400_000);
  let clock = installed;

  const results = async () =>
    (
      await installation.db
        .selectFrom("result_state")
        .innerJoin("repository", "repository.id", "result_state.repository_id")
        .select([
          "repository.name",
          "recipe_id",
          "raw_status",
          "effective_status",
          "since",
          "enforcement",
          "weight",
          "policy",
          "fingerprint",
        ])
        .orderBy("repository.name")
        .orderBy("recipe_id")
        .execute()
    ).map((row) => ({ ...row, since: row.since.toISOString() }));
  const transitions = async () =>
    (
      await installation.db
        .selectFrom("result_transition")
        .select(["repository_id", "recipe_id", "from_status", "to_status", "at"])
        .orderBy("id")
        .execute()
    ).map((row) => JSON.stringify(row));

  beforeAll(async () => {
    provider = new MemoryProvider("acme", {
      repositories: [
        { name: "good", files: { "README.md": "# good", LICENSE: "MIT", "SECURITY.md": "x" } },
        { name: "plain", files: { "README.md": "# plain" } },
        { name: "bare", files: { "notes.txt": "x" } },
      ],
    });
    // A control repo as M1 knew it: recipes, and no policies/ directory.
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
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
  }, 120_000);
  afterAll(async () => {
    await installation?.close();
    if (control) await rm(control, { recursive: true, force: true });
  });

  test("the first run after the upgrade loses nothing, evaluates nothing, and derives what M2 adds", async () => {
    // Forty days ago: installed, first run. Thirty days ago: a license appeared somewhere.
    expect((await installation.run()).status).toBe("completed");
    clock = new Date(installed.getTime() + 10 * 86_400_000);
    provider.push("plain", { LICENSE: "MIT" });
    expect((await installation.run()).status).toBe("completed");

    // What migration 0002 leaves of that: new columns empty, new tables empty, and a catalog
    // version whose key no engine of M2 would compute.
    const db = installation.db;
    await db.updateTable("result_state").set({ enforcement: null, weight: null, policy: null, exemption_id: null }).execute();
    await db
      .updateTable("catalog_version")
      .set({ governance: null, source_key: sql`'m1:' || source_key` })
      .execute();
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
    // And no run of M1 had a stage that derives anything.
    await sql`update run set stages = stages - 'resolve'`.execute(db);
    const before = { results: await results(), transitions: await transitions() };
    expect(before.results.length).toBe(12);
    expect(before.transitions.length).toBeGreaterThan(12);

    // Today: the new version starts, and runs.
    clock = new Date();
    const run = await installation.run();
    expect(run.status).toBe("completed");
    const health = run.health as {
      pairs: Record<string, number>;
      scores: Record<string, number>;
      findings: Record<string, number>;
      downloads: number;
    };
    // A new catalog version was built; its recipes are the same recipes, so nothing is evaluated.
    expect(await db.selectFrom("catalog_version").select(db.fn.countAll<number>().as("n")).executeTakeFirstOrThrow()).toEqual({
      n: 2 as never,
    });
    expect([health.pairs.stale, health.pairs.carriedForward, health.pairs.retired, health.downloads]).toEqual([0, 12, 0, 0]);

    // Nothing is lost: every result as it was, since when it was, and the same history.
    const after = await results();
    expect(after.map(({ enforcement: _e, weight: _w, policy: _p, ...kept }) => kept)).toEqual(
      before.results.map(({ enforcement: _e, weight: _w, policy: _p, ...kept }) => kept),
    );
    expect(await transitions()).toEqual(before.transitions);

    // Everything counts, as it did when there was nothing to say otherwise (S1, S10).
    expect(after.map((row) => [row.recipe_id, row.enforcement, row.weight, row.policy]).slice(0, 4)).toEqual([
      ["license", "enforced", 5, "(every recipe)"],
      ["readme", "enforced", 2, "(every recipe)"],
      ["readme-first", "enforced", 1, "(every recipe)"],
      ["security", "enforced", 10, "(every recipe)"],
    ]);
    expect(new Set(after.map((row) => `${row.enforcement} ${row.policy}`))).toEqual(new Set(["enforced (every recipe)"]));

    const scores = Object.fromEntries(
      (
        await db
          .selectFrom("repository_score")
          .innerJoin("repository", "repository.id", "repository_score.repository_id")
          .select(["repository.name", "score", "grade", "capped"])
          .execute()
      ).map((row) => [row.name, [row.score === null ? null : Math.round(row.score * 10) / 10, row.grade, row.capped]]),
    );
    expect(scores).toEqual({
      good: [100, "A", false],
      // 8 of 18: the license and both README recipes pass, the critical one fails.
      plain: [44.4, "D", false],
      // Nothing passes; the recipe that waits for the README is blocked and counts nowhere.
      bare: [0, "F", false],
    });

    // A finding for every failure, dated from when the failure began — not from the upgrade.
    const findings = (
      await db
        .selectFrom("finding")
        .innerJoin("repository", "repository.id", "finding.repository_id")
        .select(["repository.name", "recipe_id", "opened_at", "closed_at", "regression"])
        .orderBy("repository.name")
        .orderBy("recipe_id")
        .execute()
    ).map((row) => [row.name, row.recipe_id, calendarDay(row.opened_at), row.closed_at, row.regression]);
    const first = calendarDay(installed);
    expect(findings).toEqual([
      ["bare", "license", first, null, false],
      ["bare", "readme", first, null, false],
      ["bare", "security", first, null, false],
      ["plain", "security", first, null, false],
    ]);
    expect(health.findings).toEqual({ opened: 4, closed: 0, regressions: 0 });
    expect(health.scores).toEqual({ scored: 3, unscored: 0 });

    // The upgrade itself is not something the organization did: no annotation claims a change.
    expect(await db.selectFrom("annotation").select(["kind", "subject"]).execute()).toEqual([]);
    // The run wrote today's snapshot. The days before are not its to write: they are derived (below).
    expect((await db.selectFrom("rollup_daily").select("day").distinct().execute()).map((row) => row.day)).toEqual([calendarDay(clock)]);
    const today = await db
      .selectFrom("rollup_daily")
      .select(["repositories", "metrics"])
      .where("dimension", "=", "all")
      .executeTakeFirstOrThrow();
    // Old failures are not "opened today", and are as old as they are.
    expect(today).toMatchObject({ repositories: 3, metrics: { open: 4, opened: 0, ages: [0, 0, 4, 0] } });
  }, 120_000);

  test("the run after that has nothing to do", async () => {
    const run = await installation.run();
    const health = run.health as { pairs: Record<string, number>; findings: Record<string, number> };
    expect([run.status, health.pairs.stale, health.findings.opened, health.findings.closed]).toEqual(["completed", 0, 0, 0]);
    expect(
      await installation.db.selectFrom("finding").select(installation.db.fn.countAll<number>().as("n")).executeTakeFirstOrThrow(),
    ).toEqual({ n: 4 as never });
  });

  test("FND4, SNP3: the history from before is derived afterwards as well, around what the runs wrote", async () => {
    const db = installation.db;
    const today = calendarDay(clock);
    const written = await db
      .selectFrom("rollup_daily")
      .selectAll()
      .where("day", "=", today)
      .orderBy("dimension")
      .orderBy("value")
      .execute();
    const result = await backfillHistory(db, { log: silentLogger, now: () => clock });
    expect(result).toMatchObject({ outcome: "done", firstDay: calendarDay(installed), days: 40, findings: 1 });
    // The failure that was fixed thirty days ago is a finding now, closed when it was fixed.
    const fixed = await db
      .selectFrom("finding")
      .innerJoin("repository", "repository.id", "finding.repository_id")
      .select(["repository.name", "recipe_id", "opened_at", "closed_at", "close_reason"])
      .where("closed_at", "is not", null)
      .execute();
    expect(
      fixed.map((row) => [row.name, row.recipe_id, calendarDay(row.opened_at), calendarDay(row.closed_at as Date), row.close_reason]),
    ).toEqual([["plain", "license", calendarDay(installed), calendarDay(new Date(installed.getTime() + 10 * 86_400_000)), "fixed"]]);
    // Forty days of scores before today's, and today's as the run left it.
    const days = (await db.selectFrom("rollup_daily").select("day").distinct().orderBy("day").execute()).map((row) => row.day);
    expect([days.length, days[0], days.at(-1)]).toEqual([41, calendarDay(installed), today]);
    expect(
      await db.selectFrom("rollup_daily").selectAll().where("day", "=", today).orderBy("dimension").orderBy("value").execute(),
    ).toEqual(written);
    // The trend the overview draws: 44.4 while the license was missing somewhere, higher since.
    const trend = await db
      .selectFrom("repo_score_daily")
      .innerJoin("repository", "repository.id", "repo_score_daily.repository_id")
      .select(["day", "score"])
      .where("repository.name", "=", "plain")
      .orderBy("day")
      .execute();
    expect(trend.length).toBe(41);
    expect(Math.round((trend[0]?.score ?? 0) * 10) / 10).toBe(Math.round(((2 + 1) / 18) * 1000) / 10);
    expect(Math.round((trend.at(-1)?.score ?? 0) * 10) / 10).toBe(44.4);
  });
});
