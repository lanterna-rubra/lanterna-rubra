/**
 * Spans out, over OTLP: one `POST` of JSON to `<endpoint>/v1/traces` for each batch.
 *
 * The exporter is never allowed to hold work: a span is put in a bounded queue and the caller
 * goes on. One request is under way at a time, with a time limit; a batch the collector did
 * not take is dropped, not kept for another try — a collector that is away for an hour must
 * cost a run nothing, in time or in memory. What was dropped is counted.
 */
import { withoutTrailingSlashes } from "@lanterna-rubra/core";

import type { AttributeValue, FinishedSpan, SpanSink } from "./trace.ts";

export interface OtlpOptions {
  /** The collector, without `/v1/traces`. */
  endpoint: string;
  headers?: Record<string, string>;
  /** What every span of this process is from: `service.name` and the rest. */
  resource: Record<string, AttributeValue>;
  /** The name and version of what made the spans. */
  scope: { name: string; version: string };
  fetch?: typeof fetch;
  /** Spans in one request. Default 256. */
  batchSize?: number;
  /** Spans kept while a request is under way. Default 4096. */
  queueSize?: number;
  /** How long spans wait for a batch to fill. Default two seconds. */
  intervalMs?: number;
  /** How long one request may take. Default five seconds. */
  timeoutMs?: number;
  onExported?(spans: number): void;
  onDropped?(reason: "queue_full" | "export_failed", spans: number): void;
  /** Told when a request fails — not every time: once a minute at most. */
  onFailure?(message: string): void;
}

const KINDS = { internal: 1, server: 2, client: 3 } as const;

const value = (item: AttributeValue) =>
  typeof item === "string"
    ? { stringValue: item }
    : typeof item === "boolean"
      ? { boolValue: item }
      : Number.isInteger(item)
        ? // A 64-bit integer is written as text in the JSON form.
          { intValue: String(item) }
        : { doubleValue: item };

const attributes = (items: Record<string, AttributeValue>) => Object.entries(items).map(([key, item]) => ({ key, value: value(item) }));

const nanos = (ms: number) => `${Math.round(ms)}000000`;

/** The body of one request: every span under the one resource this process is. */
export function otlpBody(spans: readonly FinishedSpan[], options: Pick<OtlpOptions, "resource" | "scope">): unknown {
  return {
    resourceSpans: [
      {
        resource: { attributes: attributes(options.resource) },
        scopeSpans: [
          {
            scope: options.scope,
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
              name: span.name,
              kind: KINDS[span.kind],
              startTimeUnixNano: nanos(span.start),
              endTimeUnixNano: nanos(span.end),
              attributes: attributes(span.attributes),
              events: span.events.map((event) => ({
                name: event.name,
                timeUnixNano: nanos(event.at),
                attributes: attributes(event.attributes),
              })),
              // 2 is an error; a span that is not one says nothing.
              status: span.error === undefined ? {} : { code: 2, message: span.error },
            })),
          },
        ],
      },
    ],
  };
}

export class OtlpExporter implements SpanSink {
  private readonly url: string;
  private readonly batchSize: number;
  private readonly queueSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private queue: FinishedSpan[] = [];
  private sending: Promise<void> | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private lastFailureSaid = 0;
  private stopped = false;

  constructor(private readonly options: OtlpOptions) {
    this.url = `${withoutTrailingSlashes(options.endpoint)}/v1/traces`;
    this.batchSize = options.batchSize ?? 256;
    this.queueSize = options.queueSize ?? 4096;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.fetchImpl = options.fetch ?? fetch;
    this.timer = setInterval(() => this.kick(), options.intervalMs ?? 2_000);
    // Spans waiting to be sent are not a reason for a process to stay up.
    this.timer.unref?.();
  }

  add(span: FinishedSpan): void {
    if (this.stopped) return;
    if (this.queue.length >= this.queueSize) {
      this.options.onDropped?.("queue_full", 1);
      return;
    }
    this.queue.push(span);
    if (this.queue.length >= this.batchSize) this.kick();
  }

  private kick(): void {
    if (this.sending || this.queue.length === 0) return;
    const batch = this.queue.splice(0, this.batchSize);
    this.sending = this.send(batch).finally(() => {
      this.sending = undefined;
      // What gathered meanwhile does not wait for the clock.
      if (this.queue.length >= this.batchSize) this.kick();
    });
  }

  private async send(batch: FinishedSpan[]): Promise<void> {
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...this.options.headers },
        body: JSON.stringify(otlpBody(batch, this.options)),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      this.options.onExported?.(batch.length);
    } catch (error) {
      this.options.onDropped?.("export_failed", batch.length);
      if (Date.now() - this.lastFailureSaid >= 60_000) {
        this.lastFailureSaid = Date.now();
        this.options.onFailure?.((error as Error).message);
      }
    }
  }

  /** Send what is waiting, and wait for it — for as long as the requests' own time limit, no longer. */
  async flush(): Promise<void> {
    for (let rounds = 0; rounds < 64 && (this.sending || this.queue.length > 0); rounds++) {
      this.kick();
      await this.sending;
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
    this.stopped = true;
  }
}

/** `key=value,key2=value2`, as `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_RESOURCE_ATTRIBUTES` are written. Values may be URL-encoded. */
export function parsePairs(text: string | undefined): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const part of (text ?? "").split(",")) {
    const item = part.trim();
    if (item === "") continue;
    const separator = item.indexOf("=");
    if (separator <= 0) return undefined;
    const raw = item.slice(separator + 1).trim();
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // Not encoded: it is what it is.
    }
    out[item.slice(0, separator).trim()] = decoded;
  }
  return out;
}
