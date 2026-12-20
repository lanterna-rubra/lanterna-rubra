import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { secretMask } from "@lanterna-rubra/core";

import { createLogger } from "../src/log.ts";
import {
  activeContext,
  childContext,
  createTelemetry,
  DEFINITIONS,
  formatTraceparent,
  LABELS,
  OFF,
  OtlpExporter,
  parsePairs,
  parseTraceparent,
  PREFIX,
  Registry,
  serveMetrics,
  SpanBuffer,
  Tracer,
} from "../src/telemetry/index.ts";
import { memorySink, parseMetrics, standInCollector } from "./metrics-page.ts";
import { until } from "./support.ts";

describe("the registry", () => {
  test("writes counters, gauges, summaries and histograms as a scraper reads them", async () => {
    const registry = new Registry(true);
    const requests = registry.add({ name: "t_requests_total", type: "counter", labels: ["kind"], help: "Requests.", by: "test" } as const);
    const queue = registry.add({ name: "t_queue", type: "gauge", labels: [], help: "Waiting.", by: "test" } as const);
    const stage = registry.add({ name: "t_stage_seconds", type: "summary", labels: ["stage"], help: "Stages.", by: "test" } as const);
    const job = registry.add({ name: "t_job_seconds", type: "histogram", labels: [], buckets: [1, 5], help: "Jobs.", by: "test" } as const);
    requests.inc({ kind: "read" });
    requests.inc({ kind: "read" }, 2);
    requests.inc({ kind: "write" });
    queue.set({}, 7);
    stage.observe({ stage: "plan" }, 1.5);
    stage.observe({ stage: "plan" }, 2.5);
    for (const seconds of [0.5, 1, 3, 30]) job.observe({}, seconds);

    const page = parseMetrics(await registry.render());
    expect(Object.fromEntries(page.types)).toEqual({
      t_job_seconds: "histogram",
      t_queue: "gauge",
      t_requests_total: "counter",
      t_stage_seconds: "summary",
    });
    expect(page.value("t_requests_total", { kind: "read" })).toBe(3);
    expect(page.value("t_requests_total", { kind: "write" })).toBe(1);
    expect(page.value("t_queue")).toBe(7);
    expect([page.value("t_stage_seconds_sum", { stage: "plan" }), page.value("t_stage_seconds_count", { stage: "plan" })]).toEqual([4, 2]);
    // A bucket counts everything at or under its bound, and the last one everything.
    expect(page.of("t_job_seconds_bucket").map((sample) => [sample.labels.le, sample.value])).toEqual([
      ["1", 2],
      ["5", 3],
      ["+Inf", 4],
    ]);
    expect([page.value("t_job_seconds_sum"), page.value("t_job_seconds_count")]).toEqual([34.5, 4]);
  });

  test("a value with a quote, a backslash or a line break in it is escaped, and read back as it was", async () => {
    const registry = new Registry(true);
    const odd = registry.add({
      name: "t_odd_total",
      type: "counter",
      labels: ["kind"],
      help: 'A "help" with a \\ and\na break.',
      by: "test",
    } as const);
    const value = 'say "hi"\\ and\nmore';
    odd.inc({ kind: value });
    const text = await registry.render();
    expect(text.split("\n").length).toBe(4);
    const page = parseMetrics(text);
    expect(page.of("t_odd_total")[0]?.labels.kind).toBe(value);
    expect(page.help.get("t_odd_total")).toBe('A "help" with a \\\\ and\\na break.');
  });

  test("a count of what has not happened yet is zero, not absent", async () => {
    const registry = new Registry(true);
    registry.add({ name: "t_events_total", type: "counter", labels: [], help: "Events.", by: "test" } as const);
    registry.add({ name: "t_by_kind_total", type: "counter", labels: ["kind"], help: "By kind.", by: "test" } as const);
    const page = parseMetrics(await registry.render());
    expect(page.value("t_events_total")).toBe(0);
    expect(page.of("t_by_kind_total")).toEqual([]);
  });

  test("what is read when the page is asked for is read then; a reading that fails leaves the rest of the page", async () => {
    const registry = new Registry(true);
    const now = registry.add({ name: "t_now", type: "gauge", labels: [], help: "Now.", by: "test" } as const);
    let reading = 0;
    registry.onCollect(() => now.set({}, ++reading));
    registry.onCollect(() => {
      throw new Error("the database is away");
    });
    const errors: string[] = [];
    expect(parseMetrics(await registry.render()).value("t_now")).toBe(1);
    expect(parseMetrics(await registry.render((error) => errors.push(error.message))).value("t_now")).toBe(2);
    expect(errors).toEqual(["the database is away"]);
  });

  test("off, the metrics are there and keep nothing", async () => {
    const { metrics, registry } = OFF;
    metrics.runs.inc({ kind: "full", status: "completed" });
    metrics.jobs.set({ status: "queued" }, 4);
    metrics.jobSeconds.observe({}, 1);
    metrics.recipeSeconds.observe({ recipe: "has-readme", status: "pass" }, 1);
    let collected = false;
    registry.onCollect(() => {
      collected = true;
    });
    expect(await registry.render()).toBe("");
    expect(registry.size).toBe(0);
    expect(collected).toBe(false);
  });
});

describe("the metrics the server has", () => {
  const all = Object.values(DEFINITIONS);

  test("every name is the product's, in base units, and a counter says it is one", () => {
    for (const definition of all) {
      // The conventional names of what every process reports are nobody's to prefix.
      if (!definition.name.startsWith("process_")) expect(definition.name.startsWith(PREFIX)).toBe(true);
      expect(definition.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(definition.name.endsWith("_total")).toBe(definition.type === "counter");
      expect(definition.name).not.toMatch(/_(ms|milliseconds|minutes|kb|mb)(_|$)/);
      expect(definition.help.length).toBeGreaterThan(10);
    }
    expect(new Set(all.map((definition) => definition.name)).size).toBe(all.length);
  });

  test("no label names a repository, a run, a job, a commit or a person", () => {
    const allowed: readonly string[] = LABELS;
    for (const definition of all) for (const label of definition.labels) expect(allowed, `${definition.name}: ${label}`).toContain(label);
    for (const forbidden of ["repository", "repo", "run", "job", "commit", "sha", "user", "login", "actor", "worker", "path", "url"])
      expect(allowed).not.toContain(forbidden);
  });

  test("the process reports itself: when it started, its memory, its processor time, and what it is", async () => {
    const telemetry = createTelemetry({ metrics: true, role: "worker", version: "1.2.3", isolation: "sandbox" });
    const page = parseMetrics(await telemetry.registry.render());
    expect(page.value("lr_build_info", { version: "1.2.3", role: "worker", isolation: "sandbox" })).toBe(1);
    const started = page.value("process_start_time_seconds") as number;
    expect(Math.abs(started - (Date.now() / 1000 - process.uptime()))).toBeLessThan(5);
    expect(page.value("process_resident_memory_bytes")).toBeGreaterThan(1_000_000);
    expect(page.value("process_cpu_seconds_total")).toBeGreaterThan(0);
    expect(page.types.get("process_cpu_seconds_total")).toBe("counter");
  });

  test("the page is served on a port of its own: GET /metrics, and nothing else", async () => {
    const telemetry = createTelemetry({ metrics: true, role: "api", version: "1.2.3" });
    const server = serveMetrics(telemetry, { hostname: "127.0.0.1", port: 0 });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const page = await fetch(`${base}/metrics`);
      expect([page.status, page.headers.get("content-type")]).toEqual([200, "text/plain; version=0.0.4; charset=utf-8"]);
      expect(parseMetrics(await page.text()).value("lr_build_info", { version: "1.2.3", role: "api", isolation: "" })).toBe(1);
      for (const [method, path] of [
        ["POST", "/metrics"],
        ["GET", "/"],
        ["GET", "/healthz"],
        ["GET", "/api/v1/status"],
        ["GET", "/metrics/more"],
      ] as const) {
        const answer = await fetch(`${base}${path}`, { method });
        expect([method, path, answer.status]).toEqual([method, path, 404]);
        await answer.body?.cancel();
      }
    } finally {
      await server.stop(true);
    }
  });
});

describe("trace context", () => {
  test("is written and read as W3C says, and anything else is no context", () => {
    const context = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", sampled: true };
    expect(formatTraceparent(context)).toBe("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01");
    expect(parseTraceparent(formatTraceparent(context))).toEqual(context);
    expect(parseTraceparent(formatTraceparent({ ...context, sampled: false }))?.sampled).toBe(false);
    for (const bad of [
      undefined,
      null,
      "",
      "garbage",
      "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331",
      "00-00000000000000000000000000000000-b7ad6b7169203331-01",
      "00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01",
      "00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01",
      "01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    ])
      expect(parseTraceparent(bad)).toBeUndefined();
  });

  test("the span of a stage follows from the run's, the same in every process, and differs by stage and by run", () => {
    const tracer = new Tracer({ sink: memorySink() });
    const run = tracer.newContext();
    const evaluate = childContext(run, "stage evaluate");
    expect(evaluate).toEqual(childContext({ ...run }, "stage evaluate"));
    expect(evaluate.traceId).toBe(run.traceId);
    expect(evaluate.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(evaluate.spanId).not.toBe(childContext(run, "stage plan").spanId);
    expect(evaluate.spanId).not.toBe(childContext(tracer.newContext(), "stage evaluate").spanId);
  });
});

describe("spans", () => {
  test("a span carried through await is the parent of what starts within it, and the one a log line names", async () => {
    const sink = memorySink();
    const tracer = new Tracer({ sink });
    const lines: Array<Record<string, unknown>> = [];
    const log = createLogger({ write: (line) => void lines.push(JSON.parse(line)) });
    const root = tracer.start("run", { root: true, attributes: { "lr.run.id": 7 } });
    await tracer.run(root, async () => {
      await Bun.sleep(1);
      await tracer.span("stage plan", {}, async (span) => {
        await Bun.sleep(1);
        log.info("within the stage");
        // Two things at once each keep their own.
        await Promise.all(
          ["a", "b"].map((name) =>
            tracer.span(`job ${name}`, {}, async () => {
              await Bun.sleep(name === "a" ? 5 : 1);
              tracer.record(`request ${name}`, { start: Date.now() - 3, end: Date.now(), kind: "client" });
              log.info(`within job ${name}`);
            }),
          ),
        );
        span.set({ "lr.jobs": 2 });
      });
      log.info("within the run");
    });
    root.end();
    log.info("outside");

    const by = Object.fromEntries(sink.spans.map((span) => [span.name, span]));
    expect(sink.spans.map((span) => span.name).sort()).toEqual(["job a", "job b", "request a", "request b", "run", "stage plan"]);
    expect(new Set(sink.spans.map((span) => span.traceId)).size).toBe(1);
    expect(by.run?.parentSpanId).toBeUndefined();
    expect(by["stage plan"]?.parentSpanId).toBe(by.run?.spanId);
    expect(by["job a"]?.parentSpanId).toBe(by["stage plan"]?.spanId);
    expect(by["request a"]?.parentSpanId).toBe(by["job a"]?.spanId);
    expect(by["request b"]?.parentSpanId).toBe(by["job b"]?.spanId);
    expect(by["request a"]?.kind).toBe("client");
    expect(by["stage plan"]?.attributes).toEqual({ "lr.jobs": 2 });
    expect((by["stage plan"]?.end as number) >= (by["stage plan"]?.start as number)).toBe(true);

    const line = (message: string) => lines.find((entry) => entry.message === message) as Record<string, unknown>;
    expect([line("within the stage").trace, line("within the stage").span]).toEqual([by.run?.traceId, by["stage plan"]?.spanId]);
    expect(line("within job a").span).toBe(by["job a"]?.spanId);
    expect(line("within job b").span).toBe(by["job b"]?.spanId);
    expect(line("within the run").span).toBe(by.run?.spanId);
    expect("trace" in line("outside") || "span" in line("outside")).toBe(false);
    expect(activeContext()).toBeUndefined();
  });

  test("a span that throws says so, ends, and lets the error through", async () => {
    const sink = memorySink();
    const tracer = new Tracer({ sink });
    const failed = tracer.span("stage inventory", { root: true }, async () => {
      throw new Error("the provider is away");
    });
    await expect(failed).rejects.toThrow("the provider is away");
    expect(sink.spans).toMatchObject([{ name: "stage inventory", error: "the provider is away" }]);
  });

  test("outside every span nothing is a span; nothing is traced without somewhere to send it", async () => {
    const sink = memorySink();
    const tracer = new Tracer({ sink });
    // Nothing starts a trace by accident: a request made outside any span leaves none.
    tracer.record("request", { start: 1, end: 2 });
    expect(await tracer.span("orphan", {}, (span) => span === tracer.none)).toBe(true);
    expect(sink.spans).toEqual([]);

    const off = new Tracer();
    expect(off.enabled).toBe(false);
    const span = off.start("run", { root: true });
    expect(span).toBe(off.none);
    span.set({ a: 1 }).event("b").fail("c").end();
    expect(await off.span("stage", { root: true }, () => activeContext())).toBeUndefined();
    expect(off.remote({ traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true })).toBe(off.none);
  });

  test("what a buffer holds is sent whole or not at all, and what did not fit is counted", () => {
    const sink = memorySink();
    const tracer = new Tracer({ sink });
    const parent = tracer.newContext();
    const kept = new SpanBuffer(3);
    const job = tracer.start("job", { parent, sink: kept });
    tracer.run(job, () => {
      for (let index = 0; index < 4; index++) tracer.record(`request ${index}`, { start: 1, end: 2 });
    });
    job.end();
    expect(sink.spans).toEqual([]);
    expect(kept.dropped).toBe(2);
    kept.flushTo(sink);
    expect(sink.spans.map((span) => span.name)).toEqual(["request 0", "request 1", "request 2"]);
    expect(sink.spans.every((span) => span.traceId === parent.traceId)).toBe(true);

    const dropped = new SpanBuffer();
    tracer.start("job", { parent, sink: dropped }).end();
    dropped.discard();
    dropped.flushTo(sink);
    expect(sink.spans.length).toBe(3);
  });

  test("everything a span carries passes through the redactor: a secret in an attribute, an event or an error does not leave", () => {
    const sink = memorySink();
    const secret = "s3rv1ce-t0ken/with+odd=chars";
    const tracer = new Tracer({ sink, mask: secretMask([secret]) });
    const span = tracer.start("job", { root: true, attributes: { note: `sent ${secret}` } });
    span.event("recipe error", { detail: `base64 ${Buffer.from(secret).toString("base64")}` });
    span.fail(`401 for ${secret}, with Authorization: Bearer ghs_${"a".repeat(36)}`);
    span.end();
    tracer.emit({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      name: "run",
      kind: "internal",
      start: 1,
      end: 2,
      attributes: { error: secret },
      events: [],
      error: secret,
    });
    const sent = JSON.stringify(sink.spans);
    for (const form of [secret, Buffer.from(secret).toString("base64"), encodeURIComponent(secret), "ghs_aaaa"])
      expect(sent).not.toContain(form);
    expect(sink.spans[0]?.attributes.note).toBe("sent [REDACTED]");
  });
});

describe("the exporter", () => {
  const span = (name: string) => ({
    traceId: "0af7651916cd43dd8448eb211c80319c",
    spanId: "b7ad6b7169203331",
    parentSpanId: "00f067aa0ba902b7",
    name,
    kind: "client" as const,
    start: 1_700_000_000_000,
    end: 1_700_000_000_250,
    attributes: { "lr.connection": "main", "http.response.status_code": 200, ratio: 0.5, ok: true },
    events: [{ name: "recipe error", at: 1_700_000_000_100, attributes: { "lr.recipe": "has-readme" } }],
  });
  const counted = () => {
    const counts = { exported: 0, queue_full: 0, export_failed: 0, failures: [] as string[] };
    return {
      counts,
      hooks: {
        onExported: (spans: number) => void (counts.exported += spans),
        onDropped: (reason: "queue_full" | "export_failed", spans: number) => void (counts[reason] += spans),
        onFailure: (message: string) => void counts.failures.push(message),
      },
    };
  };
  const resource = { "service.name": "lanterna-rubra", "lr.role": "worker" };
  const scope = { name: "lanterna-rubra", version: "1.2.3" };

  test("sends spans as OTLP over HTTP, as JSON, with the headers it was given", async () => {
    const headers: Array<string | null> = [];
    const collector = standInCollector((request) => void headers.push(request.headers.get("authorization")));
    const { counts, hooks } = counted();
    const exporter = new OtlpExporter({
      endpoint: `${collector.url}/`,
      headers: { authorization: "Bearer collector-key" },
      resource,
      scope,
      intervalMs: 20,
      ...hooks,
    });
    try {
      exporter.add(span("provider content.archive"));
      exporter.add({ ...span("job"), error: "the job was given up" });
      await until(async () => collector.spans.length === 2);
      expect(headers).toEqual(["Bearer collector-key"]);
      expect(collector.spans[0]).toEqual({
        traceId: "0af7651916cd43dd8448eb211c80319c",
        spanId: "b7ad6b7169203331",
        parentSpanId: "00f067aa0ba902b7",
        name: "provider content.archive",
        kind: 3,
        start: 1_700_000_000_000_000_000n,
        end: 1_700_000_000_250_000_000n,
        attributes: { "lr.connection": "main", "http.response.status_code": 200, ratio: 0.5, ok: true },
        events: [{ name: "recipe error", attributes: { "lr.recipe": "has-readme" } }],
        resource,
      });
      expect(collector.spans[1]?.error).toBe("the job was given up");
      // The wire form: identifiers in hexadecimal, times as text, a whole number as text and marked as one.
      const sent = JSON.parse(collector.bodies[0] as string).resourceSpans[0];
      expect(sent.scopeSpans[0].scope).toEqual(scope);
      expect(sent.scopeSpans[0].spans[0].startTimeUnixNano).toBe("1700000000000000000");
      expect(sent.scopeSpans[0].spans[0].attributes).toContainEqual({ key: "http.response.status_code", value: { intValue: "200" } });
      expect(sent.scopeSpans[0].spans[0].attributes).toContainEqual({ key: "ratio", value: { doubleValue: 0.5 } });
      expect(sent.scopeSpans[0].spans[0].status).toEqual({});
      expect(counts).toEqual({ exported: 2, queue_full: 0, export_failed: 0, failures: [] });
    } finally {
      await exporter.stop();
      await collector.stop();
    }
  });

  test("what waits when the process stops is sent before it does", async () => {
    const collector = standInCollector();
    const exporter = new OtlpExporter({ endpoint: collector.url, resource, scope, intervalMs: 60_000, batchSize: 2 });
    for (let index = 0; index < 5; index++) exporter.add(span(`span ${index}`));
    await exporter.stop();
    expect(collector.spans.map((sent) => sent.name)).toEqual(["span 0", "span 1", "span 2", "span 3", "span 4"]);
    expect(collector.requests).toBe(3);
    // After it stopped it takes nothing.
    exporter.add(span("late"));
    await Bun.sleep(30);
    expect(collector.spans.length).toBe(5);
    await collector.stop();
  });

  for (const [name, endpoint, answer] of [
    ["is not there", "http://127.0.0.1:1", undefined],
    ["answers with an error", undefined, () => new Response("no", { status: 500 })],
    ["does not answer in time", undefined, () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("{}")), 2_000))],
  ] as const) {
    test(`a collector that ${name} costs the caller nothing: spans are dropped past a bound, and counted`, async () => {
      const collector = standInCollector(answer);
      const { counts, hooks } = counted();
      const exporter = new OtlpExporter({
        endpoint: endpoint ?? collector.url,
        resource,
        scope,
        intervalMs: 10,
        batchSize: 10,
        queueSize: 50,
        timeoutMs: 200,
        ...hooks,
      });
      try {
        // Handing over a span never waits for the collector, however it fares.
        const began = performance.now();
        for (let index = 0; index < 1_000; index++) exporter.add(span(`span ${index}`));
        expect(performance.now() - began).toBeLessThan(100);
        await until(async () => counts.queue_full + counts.export_failed === 1_000, 30_000);
        expect(counts.exported).toBe(0);
        // What did not fit was dropped at once; no more than the bound was ever kept.
        expect(counts.queue_full).toBeGreaterThanOrEqual(1_000 - 50 - 10);
        expect(counts.export_failed).toBeLessThanOrEqual(60);
        // Said once, not a thousand times.
        expect(counts.failures.length).toBe(1);
      } finally {
        const began = performance.now();
        await exporter.stop();
        expect(performance.now() - began).toBeLessThan(1_000);
        await collector.stop();
      }
    }, 60_000);
  }

  test("pairs are read as OpenTelemetry writes them", () => {
    expect(parsePairs(undefined)).toEqual({});
    expect(parsePairs("authorization=Bearer%20abc, x-scope = team ,")).toEqual({ authorization: "Bearer abc", "x-scope": "team" });
    expect(parsePairs("deployment.environment=production,key=a=b")).toEqual({ "deployment.environment": "production", key: "a=b" });
    expect(parsePairs("no-separator")).toBeUndefined();
    expect(parsePairs("=value")).toBeUndefined();
  });
});

describe("the operations guide", () => {
  test("the table of metrics in the operations guide is the metrics the server has", async () => {
    const guide = await Bun.file(join(import.meta.dir, "../../../docs/operations.md")).text();
    const section = guide.slice(guide.indexOf("\n## Metrics\n"), guide.indexOf("\n## Traces\n"));
    const rows = [...section.matchAll(/^\| `([a-z_]+)` \| (\w+) \| ([^|]+) \| ([^|]+) \| (.+) \|$/gm)].map((match) => ({
      name: match[1],
      type: match[2],
      labels: match[3] === "—" ? [] : (match[3] as string).split(", ").map((label) => label.replaceAll("`", "")),
      by: match[4],
      help: match[5],
    }));
    const defined = Object.values(DEFINITIONS).map((definition) => ({
      name: definition.name,
      type: definition.type,
      labels: [...definition.labels],
      by: definition.by,
      help: definition.help,
    }));
    expect(rows).toEqual(defined);
    expect(rows.length).toBeGreaterThan(40);
    // Every metric an alert of the guide is written on is one of them.
    const named = new Set(defined.map((definition) => definition.name));
    const alerts = section.slice(section.indexOf("### What to alert on"));
    const used = [...alerts.matchAll(/\b((?:lr|process)_[a-z_]+)\b/g)].map((match) => match[1] as string);
    expect(used.length).toBeGreaterThan(10);
    for (const name of used) expect(named.has(name), name).toBe(true);
  });
});
