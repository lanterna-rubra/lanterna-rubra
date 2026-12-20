import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { MemoryProvider } from "@lanterna-rubra/core";
import { createRun, ensureRunTrace, getRun, type RunRow } from "@lanterna-rubra/store";

import { collectInstallation } from "../src/installation-metrics.ts";
import { STAGES } from "../src/run/pipeline.ts";
import { createTelemetry, formatTraceparent, LABELS, parseTraceparent, type Telemetry } from "../src/telemetry/index.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";
import { memorySink, type MetricsPage, parseMetrics } from "./metrics-page.ts";
import { cleanup, code, config, described, ready } from "./world.ts";

const README = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata: { id: has-readme, version: 1.0.0, title: Has a README, description: Every repository needs one., severity: low }
spec:
  check:
    fileExists: README.md
`;
const THROWS = `export default {
  id: "always-throws", version: "1.0.0", title: "Always throws", description: "Broken.", severity: "low", inputs: ["settings"],
  async check() { throw new Error("this recipe is broken"); },
};
`;

// A name that is nowhere else: found in a label, it can only have come from the estate.
const repository = (index: number) => ({
  name: `zebrafinch-${String(index).padStart(3, "0")}`,
  files: (index % 2 === 0 ? { "README.md": "# hi" } : { "main.go": "package main" }) as Record<string, string>,
  settings: { visibility: "private" } as never,
});
const seriesOf = (page: MetricsPage) =>
  page.samples
    .map(
      (sample) =>
        `${sample.name}{${Object.entries(sample.labels)
          .map(([name, value]) => `${name}=${value}`)
          .sort()
          .join(",")}}`,
    )
    .sort();

describe("a run, as its metrics and its spans tell it", () => {
  const provider = new MemoryProvider("acme", { repositories: Array.from({ length: 6 }, (_, index) => repository(index)) });
  provider.unavailable.add("zebrafinch-003");
  const sink = memorySink();
  let telemetry: Telemetry;
  let installation: TestInstallation;
  let control: string;
  let run: RunRow;
  let page: MetricsPage;
  const scrape = async () => parseMetrics(await telemetry.registry.render());
  const health = () =>
    run.health as {
      repositories: Record<string, number>;
      evaluations: Record<string, number>;
      errors: Record<string, number>;
      findings: Record<string, number>;
    };

  beforeAll(async () => {
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\nexecution:\n  maxAttempts: 2\ncircuitBreaker:\n  minSample: 100000\n"),
      "recipes/has-readme.yml": README,
      "recipes/always-throws.ts": THROWS,
    });
    telemetry = createTelemetry({ metrics: true, sink, jobRatio: 0, role: "all", version: "0.0.0-test", isolation: "process" });
    installation = await testInstallation({ control, kit: providerKit({ main: provider }), telemetry, worker: { concurrency: 2 } });
    collectInstallation(telemetry, installation.db, () => installation.scheduler.leading, 0);
    run = await installation.run();
    page = await scrape();
  }, 180_000);

  afterAll(async () => {
    await installation?.close();
    await telemetry?.stop();
    if (control) await rm(control, { recursive: true, force: true });
  });

  test("the run and its stages are counted once, and timed as the run records them", () => {
    expect(run.status).toBe("completed");
    expect(page.value("lr_runs_total", { kind: "incremental", status: "completed" })).toBe(1);
    expect(page.sum("lr_runs_total")).toBe(1);
    for (const stage of STAGES) {
      expect(page.value("lr_run_stage_seconds_count", { kind: "incremental", stage })).toBe(1);
      const recorded = run.stages[stage];
      const seconds = (new Date(recorded?.finishedAt as string).getTime() - new Date(recorded?.startedAt as string).getTime()) / 1000;
      expect(page.value("lr_run_stage_seconds_sum", { kind: "incremental", stage })).toBeCloseTo(seconds, 3);
    }
    const finished = page.value("lr_last_run_finished_timestamp_seconds", { kind: "incremental", status: "completed" }) as number;
    expect(finished).toBe(Math.round((run.finished_at as Date).getTime() / 1000));
    expect(page.value("lr_scheduler_leader")).toBe(1);
    // Nothing is in progress any more.
    for (const stage of STAGES) expect(page.value("lr_run_stage_in_progress", { stage })).toBe(0);
  });

  test("jobs, repositories and evaluations agree with the run's health record", () => {
    const { repositories, evaluations, errors, findings } = health();
    expect(repositories).toMatchObject({ planned: 6, evaluated: 5, failed: 1 });
    expect(page.value("lr_jobs_ended_total", { outcome: "completed" })).toBe(repositories.evaluated);
    expect(page.value("lr_jobs_ended_total", { outcome: "given_up" })).toBe(repositories.failed);
    // The repository whose content cannot be had was tried, put back, tried again and given up.
    expect(page.value("lr_jobs_put_back_total", { reason: "content" })).toBe(1);
    expect(page.value("lr_jobs_started_total", { kind: "first" })).toBe(6);
    expect(page.value("lr_jobs_started_total", { kind: "retry" })).toBe(1);
    expect(page.sum("lr_jobs_ended_total")).toBe(7);
    expect(page.value("lr_job_seconds_count")).toBe(7);
    expect(page.value("lr_job_seconds_bucket", { le: "+Inf" })).toBe(7);
    expect(page.value("lr_job_step_seconds_count", { step: "token" })).toBe(7);
    expect(page.value("lr_job_step_seconds_count", { step: "download" })).toBe(7);
    // The recipe that reads only settings is evaluated also where the content could not be had.
    expect(page.value("lr_job_step_seconds_count", { step: "evaluate" })).toBe(6);
    expect(page.value("lr_download_bytes_total")).toBeGreaterThan(0);

    for (const [state, key] of Object.entries({
      in_scope: "inScope",
      planned: "planned",
      evaluated: "evaluated",
      failed: "failed",
      carried_forward: "carriedForward",
    }))
      expect([state, page.value("lr_last_run_repositories", { state })]).toEqual([state, repositories[key] as number]);

    // Every evaluation that left a record is one observation, under what it found.
    for (const [status, count] of Object.entries(evaluations))
      expect([status, page.sum("lr_recipe_evaluation_seconds_count", { status })]).toEqual([status, count]);
    expect(page.sum("lr_recipe_evaluation_seconds_count")).toBe(Object.values(evaluations).reduce((sum, count) => sum + count, 0));
    for (const [kind, count] of Object.entries(errors)) expect([kind, page.sum("lr_recipe_errors_total", { kind })]).toEqual([kind, count]);
    expect(page.sum("lr_recipe_errors_total")).toBe(Object.values(errors).reduce((sum, count) => sum + count, 0));
    expect(page.value("lr_recipe_errors_total", { recipe: "always-throws", kind: "exception" })).toBe(6);

    expect(page.value("lr_findings_total", { outcome: "opened" })).toBe(findings.opened as number);
    expect(findings.opened).toBeGreaterThan(0);
    expect(page.sum("lr_findings_total", { outcome: "closed" })).toBe(0);
  });

  test("the queue, the workers and the fixes are read from the database, by the scheduler that leads", async () => {
    expect(page.value("lr_jobs", { status: "queued" })).toBe(0);
    expect(page.value("lr_jobs", { status: "active" })).toBe(0);
    expect(page.value("lr_workers")).toBe(1);
    expect(page.value("lr_worker_slots")).toBe(2);
    expect(page.value("lr_worker_active_jobs")).toBe(0);
    expect(page.value("lr_worker_slots_wanted")).toBe(0);
    expect(page.value("lr_fixes", { state: "open" })).toBe(0);
    expect(page.value("lr_remediation_paused")).toBe(0);

    // A scheduler that does not lead says none of it: one series of each, not one for every replica.
    const standby = createTelemetry({ metrics: true, role: "scheduler", version: "0.0.0-test" });
    let leads = false;
    collectInstallation(standby, installation.db, () => leads, 0);
    const before = parseMetrics(await standby.registry.render());
    expect(before.of("lr_jobs")).toEqual([]);
    expect(before.of("lr_workers")).toEqual([]);
    expect(before.of("lr_worker_slots_wanted")).toEqual([]);
    expect(before.of("lr_last_run_repositories")).toEqual([]);
    // It takes over, and says what the other said; it is replaced, and says nothing again.
    leads = true;
    const leading = parseMetrics(await standby.registry.render());
    expect(leading.value("lr_workers")).toBe(1);
    expect(leading.value("lr_worker_slots_wanted")).toBe(0);
    expect(leading.value("lr_last_run_repositories", { state: "evaluated" })).toBe(5);
    expect(leading.of("lr_jobs").length).toBe(page.of("lr_jobs").length);
    leads = false;
    const after = parseMetrics(await standby.registry.render());
    expect(after.of("lr_jobs")).toEqual([]);
    expect(after.of("lr_workers")).toEqual([]);
    expect(after.of("lr_worker_slots_wanted")).toEqual([]);
  });

  test("the run is one trace: a span for the run, one for each stage, and under them only the job that went wrong", () => {
    const trace = parseTraceparent(run.trace);
    expect(trace).toBeDefined();
    expect(new Set(sink.spans.map((span) => span.traceId))).toEqual(new Set([trace?.traceId as string]));
    const root = sink.spans.filter((span) => span.parentSpanId === undefined);
    expect(root.map((span) => span.name)).toEqual(["run incremental"]);
    expect(root[0]).toMatchObject({
      spanId: trace?.spanId,
      attributes: { "lr.run.id": run.id, "lr.run.kind": "incremental", "lr.run.status": "completed" },
    });
    expect(root[0]?.start).toBe((run.started_at as Date).getTime());
    expect(root[0]?.end).toBe((run.finished_at as Date).getTime());

    const stages = sink.spans.filter((span) => span.name.startsWith("stage "));
    expect(stages.map((span) => span.name).sort()).toEqual(STAGES.map((stage) => `stage ${stage}`).sort());
    for (const stage of stages) {
      expect(stage.parentSpanId).toBe(root[0]?.spanId);
      const recorded = run.stages[stage.name.slice("stage ".length)];
      expect([stage.start, stage.end]).toEqual([
        new Date(recorded?.startedAt as string).getTime(),
        new Date(recorded?.finishedAt as string).getTime(),
      ]);
    }

    // Five jobs went well, and at a share of none they left no span. The sixth is told whole, both times it was tried.
    const jobs = sink.spans.filter((span) => span.name === "job");
    const evaluate = stages.find((span) => span.name === "stage evaluate");
    expect(jobs.map((span) => [span.attributes["lr.job.attempt"], span.attributes["lr.job.outcome"], span.parentSpanId])).toEqual([
      [1, "put_back", evaluate?.spanId],
      [2, "given_up", evaluate?.spanId],
    ]);
    expect(new Set(jobs.map((span) => span.attributes["lr.job.id"])).size).toBe(1);
    expect(jobs.every((span) => span.error !== undefined)).toBe(true);
    const stepsOf = (job: (typeof jobs)[number]) => sink.spans.filter((span) => span.parentSpanId === job.spanId);
    expect(stepsOf(jobs[0] as (typeof jobs)[number]).map((span) => [span.name, span.error !== undefined])).toEqual([
      ["token", false],
      ["download", true],
    ]);
    // Given up, it is still evaluated by the recipe that needs no content.
    expect(stepsOf(jobs[1] as (typeof jobs)[number]).map((span) => [span.name, span.error !== undefined])).toEqual([
      ["token", false],
      ["download", true],
      ["evaluate", false],
    ]);
    // Nothing hangs in the air: every span but the run's is under a span that was sent.
    const sent = new Set(sink.spans.map((span) => span.spanId));
    for (const span of sink.spans) if (span.parentSpanId !== undefined) expect(sent.has(span.parentSpanId)).toBe(true);
    expect(sent.size).toBe(sink.spans.length);
  });

  test("a line of the log names the trace and the span it was written in", () => {
    const trace = parseTraceparent(run.trace)?.traceId;
    const line = installation.logs.find((entry) => entry.message === "content could not be fetched; the job will be retried");
    expect(line?.trace).toBe(trace);
    const span = sink.spans.find((candidate) => candidate.spanId === line?.span);
    expect(span?.name).toBe("job");
    expect(span?.attributes["lr.job.attempt"]).toBe(1);
    // What the scheduler logs while it drives the run is within the run.
    const traced = installation.logs.filter((entry) => entry.trace !== undefined);
    expect(traced.length).toBeGreaterThan(5);
    expect(traced.every((entry) => entry.trace === trace && /^[0-9a-f]{16}$/.test(String(entry.span)))).toBe(true);
    expect(installation.logs.some((entry) => entry.trace === undefined)).toBe(true);
  });

  test("ten times the repositories are the same series, and no label says which repository", async () => {
    const before = seriesOf(page);
    for (let index = 6; index < 60; index++) provider.add(repository(index));
    Object.assign(telemetry, { jobRatio: 1 });
    sink.spans.length = 0;
    // While it happens, the page says where the run is and what is left of it.
    const seen: Array<{ stage: string | undefined; jobs: Record<string, number> }> = [];
    let over = false;
    const watching = (async () => {
      while (!over) {
        const now = await scrape();
        seen.push({
          stage: now.of("lr_run_stage_in_progress").find((sample) => sample.value === 1)?.labels.stage,
          jobs: Object.fromEntries(now.of("lr_jobs").map((sample) => [sample.labels.status as string, sample.value])),
        });
        await Bun.sleep(15);
      }
    })();
    run = await installation.run();
    over = true;
    await watching;
    expect(run.status).toBe("completed");
    const evaluating = seen.filter((look) => look.stage === "evaluate");
    expect(evaluating.length).toBeGreaterThan(3);
    // Every look adds up to the jobs of the run; early ones find jobs waiting, late ones find them done.
    for (const look of evaluating)
      expect((look.jobs.queued ?? 0) + (look.jobs.active ?? 0) + (look.jobs.done ?? 0) + (look.jobs.dead ?? 0)).toBe(60);
    expect(Math.max(...evaluating.map((look) => (look.jobs.queued ?? 0) + (look.jobs.active ?? 0)))).toBeGreaterThan(10);
    expect(Math.max(...evaluating.map((look) => look.jobs.done ?? 0))).toBeGreaterThan(10);
    expect(evaluating.some((look) => (look.jobs.active ?? 0) > 0)).toBe(true);
    const larger = await scrape();
    expect((run.health as { repositories: Record<string, number> }).repositories).toMatchObject({ planned: 60, evaluated: 59, failed: 1 });
    expect(larger.value("lr_last_run_repositories", { state: "in_scope" })).toBe(60);
    expect(larger.value("lr_runs_total", { kind: "incremental", status: "completed" })).toBe(2);

    expect(seriesOf(larger)).toEqual(before);
    const allowed: readonly string[] = [...LABELS, "le"];
    for (const sample of larger.samples) {
      for (const [label, value] of Object.entries(sample.labels)) {
        expect(allowed, `${sample.name}: ${label}`).toContain(label);
        expect(value, `${sample.name}: ${label}`).not.toMatch(/zebrafinch|acme/);
        expect(value.length).toBeLessThan(64);
      }
    }
    // The page does not name the estate anywhere else either.
    expect(await telemetry.registry.render()).not.toMatch(/zebrafinch/);

    // At a share of all, every job is told: one span each, under the stage, with its steps under it.
    const jobs = sink.spans.filter((span) => span.name === "job");
    expect(jobs.length).toBe(61);
    const evaluate = sink.spans.find((span) => span.name === "stage evaluate");
    expect(jobs.every((span) => span.parentSpanId === evaluate?.spanId)).toBe(true);
    const completed = jobs.filter((span) => span.attributes["lr.job.outcome"] === "completed");
    expect(completed.length).toBe(59);
    let downloaded = 0;
    for (const job of completed) {
      const steps = sink.spans.filter((span) => span.parentSpanId === job.spanId);
      const evaluated = steps.at(-1);
      // A repository that was evaluated the night before, and did not change, is asked only what erred then: nothing is fetched for it.
      if (steps.length === 1) expect(evaluated?.attributes).toMatchObject({ "lr.recipes": 1 });
      else {
        downloaded++;
        expect(steps.map((span) => span.name)).toEqual(["token", "download", "evaluate"]);
        expect(evaluated?.attributes).toMatchObject({ "lr.recipes": 2 });
      }
      expect(evaluated?.name).toBe("evaluate");
      expect(evaluated?.events).toEqual([
        expect.objectContaining({ name: "recipe error", attributes: { "lr.recipe": "always-throws", "lr.error.kind": "exception" } }),
      ]);
      expect(job.start <= (steps[0]?.start as number) && (evaluated?.end as number) <= job.end).toBe(true);
    }
    expect(downloaded).toBe(54);
    // A span, unlike a label, says which repository: it is how the job of one is found.
    expect(new Set(jobs.map((span) => span.attributes["lr.repository"])).size).toBe(60);
    expect(jobs[0]?.attributes["lr.repository"]).toMatch(/^acme\/zebrafinch-\d{3}$/);
  }, 180_000);
});

describe("a run that changes hands", () => {
  test("is continued in the trace it was begun in, by whoever drives it next", async () => {
    const control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/has-readme.yml": README,
    });
    const sink = memorySink();
    const telemetry = createTelemetry({ metrics: false, sink, jobRatio: 1, role: "all", version: "0.0.0-test" });
    const installation = await testInstallation({
      control,
      kit: providerKit({ main: new MemoryProvider("acme", { repositories: [repository(0), repository(1)] }) }),
      telemetry,
    });
    try {
      // A scheduler that is gone began the run, and left the context of its trace on the row.
      const created = await createRun(installation.db, { kind: "incremental", trigger: "api", requestedBy: "test", params: {} });
      const begun = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", sampled: true };
      expect(await ensureRunTrace(installation.db, created.id, formatTraceparent(begun))).toBe(formatTraceparent(begun));
      // Whoever comes second does not begin another: the first context stands.
      const other = formatTraceparent({ ...begun, traceId: "f".repeat(32) });
      expect(await ensureRunTrace(installation.db, created.id, other)).toBe(formatTraceparent(begun));

      let run = await getRun(installation.db, created.id);
      while (run?.status !== "completed" && run?.status !== "failed") {
        await installation.scheduler.tick();
        run = await getRun(installation.db, created.id);
      }
      expect(run.status).toBe("completed");
      expect(run.trace).toBe(formatTraceparent(begun));
      expect(new Set(sink.spans.map((span) => span.traceId))).toEqual(new Set([begun.traceId]));
      const root = sink.spans.find((span) => span.parentSpanId === undefined);
      expect([root?.name, root?.spanId]).toEqual(["run incremental", begun.spanId]);
      expect(sink.spans.filter((span) => span.name === "job").length).toBe(2);
      // With no page of metrics, nothing was counted along the way.
      expect(await telemetry.registry.render()).toBe("");
    } finally {
      await installation.close();
      await telemetry.stop();
      await rm(control, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("with metrics and traces off", () => {
  test("a run leaves no trace on its row, and nothing is kept", async () => {
    const control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/has-readme.yml": README,
    });
    const installation = await testInstallation({
      control,
      kit: providerKit({ main: new MemoryProvider("acme", { repositories: [repository(0)] }) }),
    });
    try {
      const run = await installation.run();
      expect(run).toMatchObject({ status: "completed", trace: null });
      expect(installation.logs.some((line) => "trace" in line || "span" in line)).toBe(false);
    } finally {
      await installation.close();
      await rm(control, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("a fix, from asked for to merged", () => {
  afterEach(cleanup);

  test("is counted where each part of it happens, and told under the run that carried it", async () => {
    const sink = memorySink();
    const telemetry = createTelemetry({ metrics: true, sink, jobRatio: 0, role: "all", version: "0.0.0-test" });
    const w = await ready({ telemetry });
    collectInstallation(telemetry, w.installation.db, () => w.installation.scheduler.leading, 0);
    const scrape = async () => parseMetrics(await telemetry.registry.render());
    const requestsBefore = (await scrape()).sum("lr_provider_requests_total");
    sink.spans.length = 0;

    const fix = await w.fix("api", "has-license");
    expect(fix.state).toBe("open");
    let page = await scrape();
    expect(page.value("lr_fixes_generated_total", { outcome: "verified" })).toBe(1);
    expect(page.sum("lr_fixes_generated_total")).toBe(1);
    expect(page.value("lr_deliveries_total", { outcome: "open" })).toBe(1);
    expect(page.value("lr_pull_requests_total", { outcome: "opened" })).toBe(1);
    expect(page.value("lr_remediator_leader")).toBe(1);
    expect(page.value("lr_fixes", { state: "open" })).toBe(1);
    expect(page.value("lr_connection_writable", { connection: "main" })).toBe(1);
    expect(page.value("lr_remediation_paused")).toBe(0);
    // What was asked of the provider to write it is counted with everything else asked of it.
    expect(page.sum("lr_provider_requests_total")).toBeGreaterThan(requestsBefore + 4);
    // And the API, by the pattern of the route: the fix's number is in no label.
    expect(
      page.value("lr_http_requests_total", { route: "/api/v1/repositories/:id/recipes/:recipeId/fix", method: "POST", class: "2xx" }),
    ).toBe(1);
    expect(page.value("lr_http_requests_total", { route: "/api/v1/fixes/:id", method: "GET", class: "2xx" })).toBe(1);
    expect(page.value("lr_http_request_seconds_count")).toBe(page.sum("lr_http_requests_total"));

    // One trace: the run that carried the fix. Under its last stage but one, the worker that made the fix and the remediator that delivered it.
    const run = await w.installation.db.selectFrom("run").selectAll().where("id", "=", fix.runId).executeTakeFirstOrThrow();
    const trace = parseTraceparent(run.trace);
    expect(new Set(sink.spans.map((span) => span.traceId))).toEqual(new Set([trace?.traceId as string]));
    const byId = new Map(sink.spans.map((span) => [span.spanId, span]));
    const stage = sink.spans.find((span) => span.name === "stage remediate");
    expect(stage?.parentSpanId).toBe(trace?.spanId);
    const generated = sink.spans.find((span) => span.name === "fix generate");
    const delivered = sink.spans.find((span) => span.name === "fix deliver");
    expect(generated).toMatchObject({
      parentSpanId: stage?.spanId,
      attributes: { "lr.fix.id": fix.id, "lr.recipe": "has-license", "lr.fix.outcome": "verified" },
    });
    expect(delivered).toMatchObject({ parentSpanId: stage?.spanId, attributes: { "lr.fix.id": fix.id, "lr.delivery.outcome": "open" } });
    expect(sink.spans.filter((span) => span.parentSpanId === generated?.spanId).map((span) => span.name)).toEqual([
      "token",
      "download",
      "generate",
      "verify",
    ]);
    // Every request that wrote the pull request is a span under the delivery.
    const wrote = sink.spans.filter((span) => span.name.startsWith("provider ") && span.parentSpanId === delivered?.spanId);
    expect(wrote.length).toBeGreaterThanOrEqual(4);
    expect(wrote.every((span) => span.kind === "client" && span.attributes["lr.connection"] === "main")).toBe(true);
    for (const span of sink.spans) if (span.parentSpanId !== undefined) expect(byId.has(span.parentSpanId), span.name).toBe(true);

    // Somebody merges it, and the next night finds that out.
    w.fake.git.merge("api", 1, "alice");
    sink.spans.length = 0;
    await w.night();
    page = await scrape();
    expect(page.value("lr_pull_requests_total", { outcome: "merged" })).toBe(1);
    expect(page.value("lr_fixes", { state: "merged" })).toBe(1);
    expect(page.value("lr_fixes", { state: "open" })).toBe(0);
    const reconciled = sink.spans.find((span) => span.name === "pull requests reconcile");
    expect(reconciled?.attributes).toMatchObject({ "lr.pull_requests.checked": 1 });
    expect(byId.size).toBeGreaterThan(0);
    expect(sink.spans.find((span) => span.spanId === reconciled?.parentSpanId)?.name).toBe("stage remediate");
    await telemetry.stop();
  }, 180_000);
});

describe("remediation, as whoever watches it sees it", () => {
  afterEach(cleanup);

  const policy = (modes: Record<string, "auto" | "manual">) =>
    `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: all\nspec:\n  recipes:\n${Object.entries(modes)
      .map(([id, mode]) => `    - id: ${id}\n      enforcement: enforced\n      fix:\n        mode: ${mode}\n`)
      .join("")}`;
  const failing = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ name: `r${index + 1}`, files: { "README.md": "# r\n", ".gitignore": "dist\n" } }));

  async function watched(options: {
    repositories: number;
    remediation: string;
    modes: Record<string, "auto" | "manual">;
    files?: Record<string, string>;
  }) {
    const telemetry = createTelemetry({ metrics: true, role: "all", version: "0.0.0-test" });
    const w = await ready({
      config: config({ mode: "read-write", remediation: options.remediation }),
      repositories: failing(options.repositories),
      ...(options.files ? { files: options.files } : {}),
      telemetry,
    });
    await updateControlRepo(w.control, { "policies/all.yml": policy(options.modes) });
    collectInstallation(telemetry, w.installation.db, () => w.installation.scheduler.leading, 0);
    return { w, telemetry, scrape: async () => parseMetrics(await telemetry.registry.render()) };
  }

  test("a dry run, and fixes that were refused, by the reason", async () => {
    const { w, telemetry, scrape } = await watched({
      repositories: 3,
      remediation: "  dryRun: true\n",
      modes: { "has-license": "auto", "ignores-env": "manual", "no-effect": "auto" },
      files: { "recipes/no-effect.ts": code("no-effect", `ctx.changes.write("UNRELATED.md", "x"); ${described}`) },
    });
    const run = await w.night();
    expect(run.health.remediation.fixes).toEqual({ dry_run: 3, rejected: 3 });
    const page = await scrape();
    expect(page.value("lr_remediation_dry_run")).toBe(1);
    expect(page.value("lr_remediation_paused")).toBe(0);
    expect(page.value("lr_fixes", { state: "dry_run" })).toBe(3);
    expect(page.value("lr_fixes", { state: "rejected" })).toBe(3);
    expect(page.value("lr_fixes", { state: "open" })).toBe(0);
    expect(page.value("lr_fixes_generated_total", { outcome: "dry_run" })).toBe(3);
    expect(page.value("lr_fixes_generated_total", { outcome: "rejected" })).toBe(3);
    // The check still fails on what the fix made of the repository.
    expect(page.of("lr_fix_rejections_total").map((sample) => [sample.labels.reason, sample.value])).toEqual([["not_verified", 3]]);
    // Nothing was written, and nothing is said to have been.
    expect(w.fake.git.writes).toEqual([]);
    expect(page.sum("lr_pull_requests_total")).toBe(0);
    await telemetry.stop();
  }, 240_000);

  test("pull requests that were declined, a recipe whose auto was suspended, writing that was paused, and no remediator", async () => {
    const { w, telemetry, scrape } = await watched({
      repositories: 4,
      remediation: "  declineMinSample: 3\n  declineThreshold: 0.5\n",
      modes: { "has-license": "auto", "ignores-env": "auto" },
    });
    await w.night();
    let page = await scrape();
    expect(page.value("lr_pull_requests_total", { outcome: "opened" })).toBe(8);
    expect(page.value("lr_fixes", { state: "open" })).toBe(8);
    expect(page.of("lr_recipe_auto_suspended")).toEqual([]);

    const number = (name: string) => w.fake.git.pulls(name).find((pull) => pull.head === "lanterna-rubra/has-license")?.number as number;
    w.fake.git.close("r1", number("r1"), "alice");
    w.fake.git.close("r2", number("r2"), "bob");
    w.fake.git.merge("r3", number("r3"));
    const run = await w.night();
    expect(run.health.remediation.breaker).toEqual({ tripped: ["has-license"], resumed: [] });
    page = await scrape();
    expect(page.value("lr_pull_requests_total", { outcome: "declined" })).toBe(2);
    expect(page.value("lr_pull_requests_total", { outcome: "merged" })).toBe(1);
    expect(page.value("lr_fixes", { state: "declined" })).toBe(2);
    expect(page.of("lr_recipe_auto_suspended").map((sample) => [sample.labels.recipe, sample.value])).toEqual([["has-license", 1]]);
    expect(page.value("lr_connection_writable", { connection: "main" })).toBe(1);

    expect((await w.api("/remediation/recipes/has-license/resume", { body: { reason: "the template was wrong; fixed" } })).status).toBe(
      200,
    );
    expect((await w.api("/remediation/pause", { body: { reason: "looking first" } })).status).toBe(200);
    page = await scrape();
    expect(page.of("lr_recipe_auto_suspended")).toEqual([]);
    expect(page.value("lr_remediation_paused")).toBe(1);

    // With no remediator, a connection that may be written to cannot be: it is read-only, and says so.
    await Promise.all(w.installation.remediators.map((remediator) => remediator.stop()));
    page = await scrape();
    expect(page.value("lr_connection_writable", { connection: "main" })).toBe(0);
    await telemetry.stop();
  }, 240_000);
});
