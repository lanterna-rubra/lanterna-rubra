import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { sql } from "kysely";

import {
  acquireLease,
  buryJob,
  claimJob,
  completeInventory,
  completeJob,
  createRun,
  enqueueJobs,
  extendLease,
  findCatalogVersion,
  insertCatalogVersion,
  inventoryCounts,
  jobCounts,
  leaseHolder,
  loadCatalogVersion,
  loadStates,
  migrate,
  nextRun,
  pauseConnection,
  pendingMigrations,
  pruneEvaluations,
  type RecipeManifestRecord,
  recordRecipeStats,
  recordStage,
  releaseJob,
  releaseLease,
  reportRateLimit,
  type RepositoryUpsert,
  type ResultWrite,
  statusAt,
  suspendedRecipes,
  syncConnections,
  updateRun,
  upsertRepositories,
  writeResults,
} from "../src/index.ts";
import { type TestDatabase, testDatabase } from "../src/testing.ts";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
  await syncConnections(t.db, [{ id: "github", provider: "github", organization: "acme" }]);
}, 120_000);
afterAll(async () => {
  await t.close();
});

const repo = (providerId: string, name: string, extra: Partial<RepositoryUpsert> = {}): RepositoryUpsert => ({
  providerId,
  name,
  fullName: `acme/${name}`,
  url: `https://github.com/acme/${name}`,
  defaultBranch: "main",
  headSha: "a".repeat(40),
  visibility: "private",
  archived: false,
  disabled: false,
  empty: false,
  fork: false,
  topics: ["backend"],
  languages: ["Go"],
  attributes: { tier: "1" },
  settings: { visibility: "private" },
  settingsHash: "s1",
  descriptorHash: "d1",
  excludedReason: null,
  ...extra,
});
const repoId = async (providerId: string) =>
  (await t.db.selectFrom("repository").select("id").where("provider_id", "=", providerId).executeTakeFirstOrThrow()).id;
const result = (recipeId: string, status: string, extra: Partial<ResultWrite> = {}): ResultWrite => ({
  recipeId,
  recipeDigest: "dg",
  fingerprint: `fp-${recipeId}`,
  status,
  evidence: [],
  durationMs: 3,
  ...extra,
});
const manifest = (id: string): RecipeManifestRecord => ({
  id,
  version: "1.0.0",
  title: `Title of ${id}`,
  description: "d",
  severity: "medium",
  tags: [],
  dependsOn: [],
  inputs: ["content"],
  network: [],
  hasFix: false,
  hasParams: false,
});

describe("migrations", () => {
  test("are idempotent and leave nothing pending", async () => {
    expect(await pendingMigrations(t.db)).toEqual([]);
    expect(await migrate(t.db)).toEqual({ applied: [] });
  });
  test("a fresh database reports what it is missing, and concurrent migrators do not collide", async () => {
    const fresh = await testDatabase({ migrate: false });
    try {
      expect(await pendingMigrations(fresh.db)).toEqual([
        "0001_initial",
        "0002_governance",
        "0003_sessions",
        "0004_tokens",
        "0005_badges",
        "0006_backfill",
        "0007_remediation",
        "0008_campaigns_and_previews",
        "0009_recipe_packages",
        "0010_run_trace",
        "0011_connection_project",
        "0012_connection_pace",
      ]);
      const outcomes = await Promise.all([migrate(fresh.db), migrate(fresh.db), migrate(fresh.db)]);
      expect(outcomes.flatMap((outcome) => outcome.applied)).toEqual([
        "0001_initial",
        "0002_governance",
        "0003_sessions",
        "0004_tokens",
        "0005_badges",
        "0006_backfill",
        "0007_remediation",
        "0008_campaigns_and_previews",
        "0009_recipe_packages",
        "0010_run_trace",
        "0011_connection_project",
        "0012_connection_pace",
      ]);
      expect(await pendingMigrations(fresh.db)).toEqual([]);
    } finally {
      await fresh.close();
    }
  });
});

describe("inventory", () => {
  test("a rename keeps the row; a repository that is no longer listed is soft-deleted and can come back", async () => {
    const first = new Date("2026-12-01T01:00:00Z");
    await upsertRepositories(
      t.db,
      "github",
      [repo("1", "api"), repo("2", "web"), repo("3", "old", { archived: true, excludedReason: "archived" })],
      first,
    );
    expect(await completeInventory(t.db, "github", first)).toEqual({ deleted: 0 });
    const apiId = await repoId("1");
    expect(await inventoryCounts(t.db)).toEqual({ total: 3, inScope: 2, excluded: { archived: 1 } });

    const second = new Date("2026-12-02T01:00:00Z");
    await upsertRepositories(
      t.db,
      "github",
      [repo("1", "billing-api", { headSha: "b".repeat(40) }), repo("3", "old", { archived: true, excludedReason: "archived" })],
      second,
    );
    expect(await completeInventory(t.db, "github", second)).toEqual({ deleted: 1 });
    const rows = await t.db
      .selectFrom("repository")
      .select(["id", "provider_id", "full_name", "head_sha", "in_scope", "excluded_reason", "deleted_at", "first_seen_at"])
      .orderBy("provider_id")
      .execute();
    expect(rows[0]).toMatchObject({ id: apiId, full_name: "acme/billing-api", head_sha: "b".repeat(40), in_scope: true, deleted_at: null });
    expect(rows[1]).toMatchObject({ provider_id: "2", in_scope: false, excluded_reason: "deleted", deleted_at: second });

    const third = new Date("2026-12-03T01:00:00Z");
    await upsertRepositories(
      t.db,
      "github",
      [repo("1", "billing-api"), repo("2", "web"), repo("3", "old", { archived: true, excludedReason: "archived" })],
      third,
    );
    await completeInventory(t.db, "github", third);
    expect(
      await t.db.selectFrom("repository").select(["in_scope", "deleted_at"]).where("provider_id", "=", "2").executeTakeFirst(),
    ).toEqual({ in_scope: true, deleted_at: null });
  });

  test("a sync that did not finish deletes nothing", async () => {
    const partial = new Date("2026-12-04T01:00:00Z");
    await upsertRepositories(t.db, "github", [repo("1", "billing-api")], partial);
    // No completeInventory: the listing failed half way.
    expect((await inventoryCounts(t.db)).inScope).toBe(2);
  });

  test("rate limits are shared state, and a pause is never shortened", async () => {
    await reportRateLimit(t.db, "github", "core", { limit: 5000, remaining: 12, resetAt: "2026-12-16T15:00:00.000Z" });
    await reportRateLimit(t.db, "github", "graphql", { limit: 5000, remaining: 4000, resetAt: "2026-12-16T15:00:00.000Z" });
    await pauseConnection(t.db, "github", new Date("2030-01-01T02:00:00Z"));
    await pauseConnection(t.db, "github", new Date("2030-01-01T01:00:00Z"));
    const row = await t.db
      .selectFrom("connection")
      .select(["rate_limits", "paused_until"])
      .where("id", "=", "github")
      .executeTakeFirstOrThrow();
    expect(row.rate_limits).toEqual({
      core: { limit: 5000, remaining: 12, resetAt: "2026-12-16T15:00:00.000Z" },
      graphql: { limit: 5000, remaining: 4000, resetAt: "2026-12-16T15:00:00.000Z" },
    });
    expect(row.paused_until).toEqual(new Date("2030-01-01T02:00:00Z"));
    await t.db.updateTable("connection").set({ paused_until: null }).execute();
  });
});

describe("catalog versions", () => {
  test("are stored once: the same source key returns the same version, and recipes come back as stored", async () => {
    const version = {
      sourceKey: "key-1",
      controlCommit: "c".repeat(40),
      digest: "catalog-digest",
      config: { schedule: { cron: "0 1 * * *" } },
      issues: [{ severity: "warning", code: "shadows_package", message: "m" }],
      governance: { implicit: true, policies: [], exemptions: [] },
      engineVersion: "0.1.0",
      recipes: [
        // As a catalog version built before 0.5 holds one: a recipe the product carried, with no source.
        {
          id: "readme-exists",
          digest: "d-readme",
          version: "1.0.0",
          kind: "standard" as const,
          origin: "standard" as const,
          manifest: manifest("readme-exists"),
        },
        {
          id: "local-rule",
          digest: "d-local",
          version: "2.0.0",
          kind: "code" as const,
          origin: "local" as const,
          file: "recipes/local-rule.ts",
          manifest: manifest("local-rule"),
          source: "export default {}",
        },
      ],
    };
    expect(await findCatalogVersion(t.db, "key-1")).toBeUndefined();
    const id = await insertCatalogVersion(t.db, version);
    expect(await insertCatalogVersion(t.db, { ...version, digest: "different", recipes: [] })).toBe(id);
    expect(await findCatalogVersion(t.db, "key-1")).toBe(id);
    const loaded = await loadCatalogVersion(t.db, id);
    expect(loaded).toMatchObject({
      id,
      digest: "catalog-digest",
      controlCommit: "c".repeat(40),
      config: version.config,
      issues: version.issues,
    });
    expect(loaded?.recipes).toEqual([version.recipes[1], version.recipes[0]] as never);
    expect((await t.db.selectFrom("recipe").select(["id", "title"]).orderBy("id").execute()).map((row) => row.id)).toEqual([
      "local-rule",
      "readme-exists",
    ]);
  });
});

describe("runs and leases", () => {
  test("a run in progress comes before one that is waiting; stages are recorded as they happen", async () => {
    const first = await createRun(t.db, { kind: "incremental", trigger: "schedule" });
    const second = await createRun(t.db, { kind: "full", trigger: "api", requestedBy: "ops" });
    expect((await nextRun(t.db))?.id).toBe(first.id);
    await updateRun(t.db, second.id, { status: "running" });
    expect((await nextRun(t.db))?.id).toBe(second.id);
    await recordStage(t.db, second.id, "plan", { startedAt: "2026-12-16T01:00:00Z" });
    await recordStage(t.db, second.id, "plan", {
      startedAt: "2026-12-16T01:00:00Z",
      finishedAt: "2026-12-16T01:00:05Z",
      detail: { jobs: 3 },
    });
    await recordStage(t.db, second.id, "evaluate", { startedAt: "2026-12-16T01:00:05Z" });
    const row = await t.db.selectFrom("run").select(["stage", "stages"]).where("id", "=", second.id).executeTakeFirstOrThrow();
    expect(row.stage).toBe("evaluate");
    expect(row.stages.plan).toEqual({ startedAt: "2026-12-16T01:00:00Z", finishedAt: "2026-12-16T01:00:05Z", detail: { jobs: 3 } });
    await updateRun(t.db, first.id, { status: "completed" });
    await updateRun(t.db, second.id, { status: "completed" });
  });

  test("one holder at a time; a lease passes on only after it expires", async () => {
    expect(await acquireLease(t.db, "scheduler", "a", 60_000)).toBe(true);
    expect(await acquireLease(t.db, "scheduler", "b", 60_000)).toBe(false);
    expect(await acquireLease(t.db, "scheduler", "a", 60_000)).toBe(true);
    expect(await leaseHolder(t.db, "scheduler")).toBe("a");
    await t.db
      .updateTable("lease")
      .set({ expires_at: new Date(Date.now() - 1000) })
      .execute();
    expect(await leaseHolder(t.db, "scheduler")).toBeUndefined();
    expect(await acquireLease(t.db, "scheduler", "b", 60_000)).toBe(true);
    expect(await acquireLease(t.db, "scheduler", "a", 60_000)).toBe(false);
    await releaseLease(t.db, "scheduler", "b");
    expect(await acquireLease(t.db, "scheduler", "a", 60_000)).toBe(true);
    await releaseLease(t.db, "scheduler", "a");
  });

  test("twenty contenders, one winner", async () => {
    const won = await Promise.all(Array.from({ length: 20 }, (_, index) => acquireLease(t.db, "contended", `holder-${index}`, 60_000)));
    expect(won.filter(Boolean)).toHaveLength(1);
  });
});

describe("the job queue", () => {
  let runId: number;
  let repositoryIds: number[];
  beforeAll(async () => {
    const at = new Date("2026-12-05T01:00:00Z");
    await upsertRepositories(
      t.db,
      "github",
      Array.from({ length: 40 }, (_, index) => repo(`q${index}`, `queue-${index}`)),
      at,
    );
    repositoryIds = (await t.db.selectFrom("repository").select("id").where("provider_id", "like", "q%").orderBy("id").execute()).map(
      (row) => row.id,
    );
    const run = await createRun(t.db, { kind: "incremental", trigger: "api" });
    await updateRun(t.db, run.id, { status: "running" });
    runId = run.id;
  });
  const jobsFor = (ids: number[], needsContent = true) =>
    ids.map((repositoryId) => ({
      runId,
      repositoryId,
      connectionId: "github",
      needsContent,
      payload: { headSha: "a".repeat(40), recipes: "all" as const },
    }));

  test("enqueueing is idempotent per run and repository", async () => {
    expect(await enqueueJobs(t.db, jobsFor(repositoryIds))).toBe(40);
    expect(await enqueueJobs(t.db, jobsFor(repositoryIds))).toBe(0);
    expect(await jobCounts(t.db, runId)).toEqual({ queued: 40, active: 0, done: 0, dead: 0 });
  });

  test("each job goes to exactly one of many concurrent claimants", async () => {
    const claimed = await Promise.all(Array.from({ length: 60 }, (_, index) => claimJob(t.db, `w${index % 6}`, 60_000)));
    const got = claimed.filter((job) => job !== undefined);
    expect(got).toHaveLength(40);
    expect(new Set(got.map((job) => job.id)).size).toBe(40);
    expect(got.every((job) => job.status === "active" && job.attempts === 1 && job.payload.recipes === "all")).toBe(true);
    expect(await claimJob(t.db, "late", 60_000)).toBeUndefined();
  });

  test("completion, release, expiry and burial", async () => {
    const jobs = await t.db.selectFrom("job").selectAll().where("run_id", "=", runId).orderBy("id").execute();
    const [a, b, c, d] = jobs as [(typeof jobs)[0], (typeof jobs)[0], (typeof jobs)[0], (typeof jobs)[0]];

    // Only the worker that holds the lease can complete the job.
    expect(await completeJob(t.db, a.id, "someone-else", {})).toBe(false);
    expect(await completeJob(t.db, a.id, a.worker_id as string, { evaluated: 5 })).toBe(true);
    expect(await completeJob(t.db, a.id, a.worker_id as string, {})).toBe(false);

    // Released with a refund: it waits, and the attempt does not count.
    await releaseJob(t.db, b.id, b.worker_id as string, { delayMs: 60_000, error: "rate limited", refund: true });
    expect(
      await t.db.selectFrom("job").select(["status", "attempts", "last_error", "worker_id"]).where("id", "=", b.id).executeTakeFirst(),
    ).toEqual({ status: "queued", attempts: 0, last_error: "rate limited", worker_id: null });
    expect(await claimJob(t.db, "x", 60_000)).toBeUndefined();

    // A lease that ran out: the job is taken over, and the previous owner can no longer finish it.
    await t.db
      .updateTable("job")
      .set({ leased_until: new Date(Date.now() - 1000) })
      .where("id", "=", c.id)
      .execute();
    expect(await extendLease(t.db, c.id, c.worker_id as string, 60_000)).toBe(true);
    await t.db
      .updateTable("job")
      .set({ leased_until: new Date(Date.now() - 1000) })
      .where("id", "=", c.id)
      .execute();
    const taken = await claimJob(t.db, "rescuer", 60_000);
    expect(taken).toMatchObject({ id: c.id, attempts: 2, worker_id: "rescuer" });
    expect(await completeJob(t.db, c.id, c.worker_id as string, {})).toBe(false);
    expect(await extendLease(t.db, c.id, c.worker_id as string, 60_000)).toBe(false);

    expect(await buryJob(t.db, d.id, d.worker_id as string, "gave up")).toBe(true);
    expect(await jobCounts(t.db, runId)).toEqual({ queued: 1, active: 37, done: 1, dead: 1 });
  });

  test("a paused connection holds back only jobs that need its API; jobs of a run that is not running are left alone", async () => {
    const run = await createRun(t.db, { kind: "incremental", trigger: "api" });
    await enqueueJobs(t.db, [
      {
        runId: run.id,
        repositoryId: repositoryIds[0] as number,
        connectionId: "github",
        needsContent: true,
        payload: { headSha: null, recipes: "all" },
      },
      {
        runId: run.id,
        repositoryId: repositoryIds[1] as number,
        connectionId: "github",
        needsContent: false,
        payload: { headSha: null, recipes: ["x"] },
      },
    ]);
    expect(await claimJob(t.db, "w", 60_000)).toBeUndefined();
    await updateRun(t.db, run.id, { status: "running" });
    await pauseConnection(t.db, "github", new Date(Date.now() + 3_600_000));
    const settingsOnly = await claimJob(t.db, "w", 60_000);
    expect(settingsOnly).toMatchObject({ run_id: run.id, needs_content: false });
    expect(await claimJob(t.db, "w", 60_000)).toBeUndefined();
    await t.db
      .updateTable("connection")
      .set({ paused_until: new Date(Date.now() - 1000) })
      .execute();
    expect(await claimJob(t.db, "w", 60_000)).toMatchObject({ run_id: run.id, needs_content: true });
    await updateRun(t.db, run.id, { status: "completed" });
    await updateRun(t.db, runId, { status: "completed" });
  });
});

describe("results", () => {
  let runId: number;
  let repositoryId: number;
  beforeAll(async () => {
    runId = (await createRun(t.db, { kind: "incremental", trigger: "api" })).id;
    repositoryId = await repoId("1");
  });
  const write = (at: string, results: ResultWrite[], headSha = "a".repeat(40)) =>
    t.db.transaction().execute((tx) => writeResults(tx, { runId, repositoryId, headSha, at: new Date(at), results }));
  const state = (recipeId: string) =>
    t.db
      .selectFrom("result_state")
      .selectAll()
      .where("repository_id", "=", repositoryId)
      .where("recipe_id", "=", recipeId)
      .executeTakeFirstOrThrow();
  const transitions = (recipeId: string) =>
    t.db
      .selectFrom("result_transition")
      .select(["from_status", "to_status", "at"])
      .where("repository_id", "=", repositoryId)
      .where("recipe_id", "=", recipeId)
      .orderBy("id")
      .execute();

  test("state is updated in place; a transition is appended only when the status changes", async () => {
    expect(
      await write("2026-12-10T01:00:00Z", [
        result("readme", "fail", { message: "No README", evidence: [{ path: "README.md", detail: "missing" }] }),
        result("license", "pass"),
      ]),
    ).toEqual({ transitions: 2 });
    expect(await write("2026-12-11T01:00:00Z", [result("readme", "fail", { message: "Still no README", fingerprint: "fp2" })])).toEqual({
      transitions: 0,
    });
    expect(await write("2026-12-12T01:00:00Z", [result("readme", "pass", { fingerprint: "fp3" })], "b".repeat(40))).toEqual({
      transitions: 1,
    });

    expect(await state("readme")).toMatchObject({
      raw_status: "pass",
      effective_status: "pass",
      fingerprint: "fp3",
      head_sha: "b".repeat(40),
      since: new Date("2026-12-12T01:00:00Z"),
      evaluated_at: new Date("2026-12-12T01:00:00Z"),
      message: null,
      evidence: [],
    });
    expect(await state("license")).toMatchObject({
      since: new Date("2026-12-10T01:00:00Z"),
      evaluated_at: new Date("2026-12-10T01:00:00Z"),
    });
    expect(await transitions("readme")).toEqual([
      { from_status: null, to_status: "fail", at: new Date("2026-12-10T01:00:00Z") },
      { from_status: "fail", to_status: "pass", at: new Date("2026-12-12T01:00:00Z") },
    ]);
    expect(
      await t.db
        .selectFrom("evaluation")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .where("repository_id", "=", repositoryId)
        .executeTakeFirst(),
    ).toEqual({ n: 4 });
  });

  test("'since' does not move while the status stays the same", async () => {
    await write("2026-12-13T01:00:00Z", [result("readme", "pass", { fingerprint: "fp4" })]);
    expect((await state("readme")).since).toEqual(new Date("2026-12-12T01:00:00Z"));
  });

  test("the status of a pair at any past moment can be reconstructed", async () => {
    expect(await statusAt(t.db, repositoryId, "readme", new Date("2026-12-09T00:00:00Z"))).toBeUndefined();
    expect(await statusAt(t.db, repositoryId, "readme", new Date("2026-12-10T12:00:00Z"))).toBe("fail");
    expect(await statusAt(t.db, repositoryId, "readme", new Date("2026-12-11T12:00:00Z"))).toBe("fail");
    expect(await statusAt(t.db, repositoryId, "readme", new Date("2026-12-12T01:00:00Z"))).toBe("pass");
    expect(await statusAt(t.db, repositoryId, "license", new Date("2026-12-20T00:00:00Z"))).toBe("pass");
  });

  test("planning reads fingerprints and statuses, per repository", async () => {
    const states = await loadStates(t.db, [repositoryId, 999_999]);
    expect([...states.keys()]).toEqual([repositoryId]);
    expect(Object.fromEntries(states.get(repositoryId) as Map<string, unknown>)).toEqual({
      readme: { fingerprint: "fp4", status: "pass" },
      license: { fingerprint: "fp-license", status: "pass" },
    });
  });

  test("a failed write leaves nothing behind", async () => {
    const before = await state("readme");
    const attempt = t.db.transaction().execute(async (tx) => {
      await writeResults(tx, {
        runId,
        repositoryId,
        headSha: null,
        at: new Date("2026-12-14T01:00:00Z"),
        results: [result("readme", "fail", { message: "x" }), result("new-recipe", "pass")],
      });
      throw new Error("the job was taken over");
    });
    await expect(attempt).rejects.toThrow("taken over");
    await attempt.catch(() => {});
    expect(await state("readme")).toEqual(before);
    expect(await t.db.selectFrom("result_state").select("recipe_id").where("recipe_id", "=", "new-recipe").execute()).toEqual([]);
  });

  test("a recipe that errors too often in a run is suspended, once", async () => {
    const breaker = { errorRatio: 0.2, minSample: 10 };
    const add = (stats: Record<string, { evaluated: number; errors: number }>) =>
      t.db.transaction().execute((tx) => recordRecipeStats(tx, runId, new Map(Object.entries(stats)), breaker));
    expect(await add({ flaky: { evaluated: 5, errors: 5 }, solid: { evaluated: 5, errors: 0 } })).toEqual([]);
    expect(await add({ flaky: { evaluated: 5, errors: 0 }, solid: { evaluated: 5, errors: 2 } })).toEqual(["flaky"]);
    expect(await add({ flaky: { evaluated: 5, errors: 5 }, solid: { evaluated: 10, errors: 2 } })).toEqual([]);
    expect(await suspendedRecipes(t.db, runId)).toEqual(["flaky"]);
    // Exactly at the threshold is not above it.
    expect(await add({ edge: { evaluated: 10, errors: 2 } })).toEqual([]);
    expect(await add({ edge: { evaluated: 0, errors: 1 } })).toEqual(["edge"]);
  });

  test("retention removes evaluation detail and nothing else", async () => {
    const states = await t.db
      .selectFrom("result_state")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow();
    const history = await t.db
      .selectFrom("result_transition")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow();
    expect(await pruneEvaluations(t.db, new Date("2026-12-11T12:00:00Z"))).toBe(3);
    expect(
      await t.db
        .selectFrom("result_state")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirst(),
    ).toEqual(states);
    expect(
      await t.db
        .selectFrom("result_transition")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirst(),
    ).toEqual(history);
  });

  test("the driver returns what was stored: JSON arrays, big integers as numbers, timestamps as dates", async () => {
    const row = await sql<{
      big: number;
      list: string[];
      at: Date;
    }>`select 9007199254740991::int8 as big, '["a","b"]'::jsonb as list, '2026-12-16T00:00:00Z'::timestamptz as at`.execute(t.db);
    expect(row.rows[0]).toEqual({ big: 9007199254740991, list: ["a", "b"], at: new Date("2026-12-16T00:00:00Z") });
  });
});

describe("a connection that is cut", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const outcome = (work: Promise<unknown>) =>
    work.then(
      () => "finished",
      (error: Error) => `failed: ${error.message}`,
    );

  test("fails the work that was using it, and nothing else: the next query gets a new connection", async () => {
    // Connections that are checked out of the pool are the ones it does not listen to: one in
    // the middle of a query, and one inside a transaction, between two statements.
    const inQuery = outcome(sql`select pg_sleep(20)`.execute(t.db));
    const inTransaction = outcome(
      t.db.transaction().execute(async (trx) => {
        await sql`select 1`.execute(trx);
        await pause(800);
        await sql`select 2`.execute(trx);
      }),
    );
    await pause(300);
    expect(await t.terminateConnections()).toBeGreaterThanOrEqual(2);
    expect(await inQuery).toStartWith("failed: ");
    expect(await inTransaction).toStartWith("failed: ");
    // Give an error nobody listens for the time to surface: it would fail this test.
    await pause(200);
    const again = await sql<{ one: number }>`select 1 as one`.execute(t.db);
    expect(again.rows).toEqual([{ one: 1 }]);
  });
});
