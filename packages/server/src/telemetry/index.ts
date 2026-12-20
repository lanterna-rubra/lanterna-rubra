/**
 * What a process measures and traces, as one thing handed to its components.
 *
 * Both halves are off unless asked for. Off, the metrics are there and keep nothing, and the
 * tracer returns the same empty span to every call: a component measures without asking
 * whether anybody listens, and pays a comparison for it.
 */
import { hostname } from "node:os";

import type { Mask } from "@lanterna-rubra/core";
import type { Server } from "bun";

import { createMetrics, type Metrics } from "./metrics.ts";
import { OtlpExporter } from "./otlp.ts";
import { CONTENT_TYPE, Registry } from "./registry.ts";
import { type SpanSink, Tracer } from "./trace.ts";

export { DEFINITIONS, LABELS, type Metrics, PREFIX, statusClass } from "./metrics.ts";
export { OtlpExporter, otlpBody, parsePairs } from "./otlp.ts";
export { CONTENT_TYPE, type MetricDefinition, Registry } from "./registry.ts";
export {
  activeContext,
  activeTraceparent,
  childContext,
  type FinishedSpan,
  formatTraceparent,
  parseTraceparent,
  Span,
  SpanBuffer,
  type SpanContext,
  type SpanSink,
  stageContext,
  Tracer,
} from "./trace.ts";

export interface TracingSettings {
  /** The collector: `OTEL_EXPORTER_OTLP_ENDPOINT`. */
  endpoint: string;
  headers?: Record<string, string>;
  /** `OTEL_SERVICE_NAME`. */
  serviceName: string;
  /** `OTEL_RESOURCE_ATTRIBUTES`. */
  resource?: Record<string, string>;
  /** The share of jobs whose spans are exported though nothing went wrong with them. */
  jobRatio: number;
}

export interface TelemetryOptions {
  metrics: boolean;
  tracing?: TracingSettings;
  /** Where spans go, instead of to a collector. For tests. */
  sink?: SpanSink;
  /** With `sink`: the share of jobs whose spans are sent though nothing went wrong with them. */
  jobRatio?: number;
  role: string;
  version: string;
  /** The isolation level, in a process that runs recipes. */
  isolation?: string;
  /** Applied to everything a span carries, as it is to every log line. */
  mask?: Mask;
  /** Told, now and then, that spans could not be exported. */
  onExportFailure?(message: string): void;
  fetch?: typeof fetch;
  /** How long spans wait for a batch to fill. For tests. */
  exportIntervalMs?: number;
}

export interface Telemetry {
  readonly metrics: Metrics;
  readonly registry: Registry;
  readonly tracer: Tracer;
  /** The share of jobs whose spans are exported though nothing went wrong with them. */
  readonly jobRatio: number;
  /** Send the spans that wait, and stop. */
  stop(): Promise<void>;
}

export function createTelemetry(options: TelemetryOptions): Telemetry {
  const registry = new Registry(options.metrics);
  const metrics = createMetrics(registry);

  if (options.metrics) {
    metrics.processStart.set({}, Math.round(Date.now() / 1000 - process.uptime()));
    metrics.buildInfo.set({ version: options.version, role: options.role, isolation: options.isolation ?? "" }, 1);
    registry.onCollect(() => {
      metrics.processMemory.set({}, process.memoryUsage().rss);
      const cpu = process.cpuUsage();
      metrics.processCpu.setTo({}, (cpu.user + cpu.system) / 1_000_000);
    });
  }

  let exporter: OtlpExporter | undefined;
  if (options.tracing) {
    exporter = new OtlpExporter({
      endpoint: options.tracing.endpoint,
      ...(options.tracing.headers ? { headers: options.tracing.headers } : {}),
      resource: {
        ...options.tracing.resource,
        "service.name": options.tracing.serviceName,
        "service.version": options.version,
        "service.instance.id": `${hostname()}-${process.pid}`,
        "lr.role": options.role,
      },
      scope: { name: "lanterna-rubra", version: options.version },
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.exportIntervalMs === undefined ? {} : { intervalMs: options.exportIntervalMs }),
      onExported: (spans) => metrics.spansExported.inc({}, spans),
      onDropped: (reason, spans) => metrics.spansDropped.inc({ reason }, spans),
      ...(options.onExportFailure ? { onFailure: options.onExportFailure } : {}),
    });
  }
  const sink = options.sink ?? exporter;
  const tracer = new Tracer({ ...(sink ? { sink } : {}), ...(options.mask ? { mask: options.mask } : {}) });
  return {
    metrics,
    registry,
    tracer,
    jobRatio: options.jobRatio ?? options.tracing?.jobRatio ?? 0,
    stop: async () => {
      await exporter?.stop();
    },
  };
}

/** Nothing measured, nothing traced. What a component has when it was handed nothing else. */
export const OFF: Telemetry = createTelemetry({ metrics: false, role: "", version: "" });

/**
 * The metrics page, on a port of its own: `GET /metrics` and nothing else. The port of the API
 * is the one an ingress exposes; this one is for whoever scrapes, inside the installation.
 */
export function serveMetrics(
  telemetry: Telemetry,
  address: { hostname: string; port: number },
  onError?: (error: Error) => void,
): Server<undefined> {
  const page = async () => new Response(await telemetry.registry.render(onError), { headers: { "content-type": CONTENT_TYPE } });
  return Bun.serve({
    hostname: address.hostname,
    port: address.port,
    routes: { "/metrics": { GET: page } },
    fetch: () => new Response("Not found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }),
  });
}
