/**
 * Spans, and the context that carries one through `await`.
 *
 * A span is a name, two moments and a few attributes, under a parent. It is kept in memory
 * until it ends, and then handed to a sink: the exporter, or a buffer whose owner decides at
 * the end whether what it holds is worth sending. Nothing here knows OpenTelemetry's wire
 * format; that is the exporter's.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { type Mask, redactValue } from "@lanterna-rubra/core";

export interface SpanContext {
  /** 32 hexadecimal digits. */
  traceId: string;
  /** 16 hexadecimal digits. */
  spanId: string;
  /** Whether whoever continues this trace elsewhere should export what it does under it. */
  sampled: boolean;
}

export type AttributeValue = string | number | boolean;
export type Attributes = Record<string, AttributeValue | null | undefined>;
export type SpanKind = "internal" | "server" | "client";

/** A span that ended, as a sink receives it. Times are milliseconds since the epoch. */
export interface FinishedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  start: number;
  end: number;
  attributes: Record<string, AttributeValue>;
  events: Array<{ name: string; at: number; attributes: Record<string, AttributeValue> }>;
  error?: string;
}

export interface SpanSink {
  add(span: FinishedSpan): void;
}

const hex = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");

/** W3C trace context: `00-<trace>-<span>-<flags>`. */
export function formatTraceparent(context: SpanContext): string {
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`;
}

export function parseTraceparent(value: string | null | undefined): SpanContext | undefined {
  const match = value ? /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value.trim()) : null;
  if (!match || /^0+$/.test(match[1] as string) || /^0+$/.test(match[2] as string)) return undefined;
  return { traceId: match[1] as string, spanId: match[2] as string, sampled: (Number.parseInt(match[3] as string, 16) & 1) === 1 };
}

/**
 * The span of something that every process can name without being told: a stage of a run.
 * Its identifier follows from the run's own span and the stage's name, so that a worker puts a
 * job under the `evaluate` stage of its run with nothing but the run's trace context — and a
 * scheduler that takes a run over continues the spans the first one began.
 */
export function childContext(parent: SpanContext, name: string): SpanContext {
  const spanId = new Bun.CryptoHasher("sha256").update(`${parent.traceId}\n${parent.spanId}\n${name}`).digest("hex").slice(0, 16);
  return { traceId: parent.traceId, spanId, sampled: parent.sampled };
}

function clean(attributes: Attributes | undefined): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(attributes ?? {})) if (value !== undefined && value !== null) out[key] = value;
  return out;
}

export class Span {
  private readonly attributes: Record<string, AttributeValue>;
  private readonly events: FinishedSpan["events"] = [];
  private error: string | undefined;
  private ended = false;

  constructor(
    readonly context: SpanContext,
    private readonly fields: { name: string; kind: SpanKind; start: number; parentSpanId?: string; attributes?: Attributes },
    /** Where it goes when it ends, and where its children go. Undefined: it is somebody else's span, named here to be a parent. */
    readonly sink: SpanSink | undefined,
    private readonly mask: Mask | undefined,
    private readonly recording: boolean,
  ) {
    this.attributes = clean(fields.attributes);
  }

  set(attributes: Attributes): this {
    if (this.recording) Object.assign(this.attributes, clean(attributes));
    return this;
  }

  /** Something that happened at a moment within the span. */
  event(name: string, attributes?: Attributes): this {
    // Bounded: a span is not a log.
    if (this.recording && this.events.length < 64) this.events.push({ name, at: Date.now(), attributes: clean(attributes) });
    return this;
  }

  fail(message: string): this {
    if (this.recording) this.error = message;
    return this;
  }

  end(at: number = Date.now()): void {
    if (!this.recording || this.ended || !this.sink) return;
    this.ended = true;
    // The redactor every log line passes through: a secret that found its way into an
    // attribute, an event or an error leaves the process no more than it would in a line.
    const safe = redactValue({ attributes: this.attributes, events: this.events, error: this.error?.slice(0, 500) }, this.mask);
    this.sink.add({
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      ...(this.fields.parentSpanId === undefined ? {} : { parentSpanId: this.fields.parentSpanId }),
      name: this.fields.name,
      kind: this.fields.kind,
      start: this.fields.start,
      end: Math.max(at, this.fields.start),
      attributes: safe.attributes,
      events: safe.events,
      ...(safe.error === undefined ? {} : { error: safe.error }),
    });
  }
}

/** Spans held until their owner knows whether they are worth sending. Bounded: what does not fit is counted. */
export class SpanBuffer implements SpanSink {
  private spans: FinishedSpan[] = [];
  dropped = 0;

  constructor(private readonly limit = 256) {}

  add(span: FinishedSpan): void {
    if (this.spans.length < this.limit) this.spans.push(span);
    else this.dropped++;
  }

  /** Hand everything on, and keep nothing. */
  flushTo(sink: SpanSink): void {
    for (const span of this.spans) sink.add(span);
    this.spans = [];
  }

  discard(): void {
    this.spans = [];
  }
}

export interface StartOptions {
  /** The span it is under. Without one it is under the span that is active; without that, it is not a span. */
  parent?: SpanContext | Span;
  /** Begin a trace: a span with no parent at all. */
  root?: boolean;
  /** Its own identifier, where that is known beforehand ({@link childContext}). */
  context?: SpanContext;
  kind?: SpanKind;
  start?: number;
  attributes?: Attributes;
  /** Keep it, and everything under it, here instead of exporting it. */
  sink?: SpanSink;
}

const storage = new AsyncLocalStorage<Span | undefined>();

/** The span the code that is running is within, if any. What a log line names. */
export function activeContext(): SpanContext | undefined {
  return storage.getStore()?.context;
}

/** The `traceparent` header of the span that is active, for a request that continues it elsewhere. */
export function activeTraceparent(): string | undefined {
  const context = activeContext();
  return context ? formatTraceparent(context) : undefined;
}

export interface TracerOptions {
  /** Where spans go when they end. Without one nothing is traced, and every call returns at once. */
  sink?: SpanSink;
  mask?: Mask;
}

export class Tracer {
  readonly enabled: boolean;
  private readonly sink: SpanSink | undefined;
  private readonly mask: Mask | undefined;
  /** What every call returns when nothing is traced: a span that keeps nothing and goes nowhere. */
  readonly none: Span;

  constructor(options: TracerOptions = {}) {
    this.sink = options.sink;
    this.mask = options.mask;
    this.enabled = options.sink !== undefined;
    this.none = new Span(
      { traceId: "", spanId: "", sampled: false },
      { name: "", kind: "internal", start: 0 },
      undefined,
      undefined,
      false,
    );
  }

  /** The context of a new trace. */
  newContext(): SpanContext {
    return { traceId: hex(16), spanId: hex(8), sampled: true };
  }

  /** A span that lives elsewhere — in another process, or in the database — as something to put spans under. */
  remote(context: SpanContext | undefined, sink?: SpanSink): Span {
    if (!this.enabled || !context) return this.none;
    return new Span(context, { name: "", kind: "internal", start: 0 }, sink ?? this.sink, this.mask, false);
  }

  start(name: string, options: StartOptions = {}): Span {
    if (!this.enabled) return this.none;
    const parent = options.parent ?? storage.getStore();
    if (parent === this.none || (parent === undefined && !options.root && !options.context)) return this.none;
    const parentContext = parent instanceof Span ? parent.context : parent;
    const context = options.context ?? {
      traceId: parentContext?.traceId ?? hex(16),
      spanId: hex(8),
      sampled: parentContext?.sampled ?? true,
    };
    return new Span(
      context,
      {
        name,
        kind: options.kind ?? "internal",
        start: options.start ?? Date.now(),
        ...(parentContext === undefined ? {} : { parentSpanId: parentContext.spanId }),
        ...(options.attributes === undefined ? {} : { attributes: options.attributes }),
      },
      options.sink ?? (parent instanceof Span ? parent.sink : undefined) ?? this.sink,
      this.mask,
      true,
    );
  }

  /** Run something with a span as the active one: what it starts is under it, what it logs names it. */
  run<T>(span: Span, body: () => T): T {
    if (!this.enabled) return body();
    return storage.run(span === this.none ? undefined : span, body);
  }

  /** A span around something: started, active while it runs, ended when it returns or throws. */
  async span<T>(name: string, options: StartOptions, body: (span: Span) => Promise<T> | T): Promise<T> {
    const span = this.start(name, options);
    if (span === this.none) return body(span);
    try {
      return await storage.run(span, () => body(span));
    } catch (error) {
      span.fail((error as Error)?.message ?? String(error));
      throw error;
    } finally {
      span.end();
    }
  }

  /** A span that is already over, under the active one: a request that was timed by whoever made it. */
  record(name: string, fields: { start: number; end: number; kind?: SpanKind; attributes?: Attributes; error?: string }): void {
    const span = this.start(name, { start: fields.start, ...(fields.kind ? { kind: fields.kind } : {}), attributes: fields.attributes });
    if (span === this.none) return;
    if (fields.error !== undefined) span.fail(fields.error);
    span.end(fields.end);
  }

  /** Send a span that ended as it is: one put together from what is stored, not one that was open here. */
  emit(span: FinishedSpan): void {
    if (!this.sink) return;
    const safe = redactValue({ attributes: span.attributes, error: span.error?.slice(0, 500) }, this.mask);
    this.sink.add({ ...span, attributes: safe.attributes, ...(safe.error === undefined ? {} : { error: safe.error }) });
  }

  /** The sink spans are exported through, for a buffer that decided to send what it holds. */
  get exporter(): SpanSink | undefined {
    return this.sink;
  }
}

/**
 * The span of a stage of a run, as any process can name it from the run's trace context alone:
 * a worker puts a job under `evaluate`, the remediator a delivery under `remediate`.
 */
export function stageContext(run: { trace: string | null }, stage: string): SpanContext | undefined {
  const context = parseTraceparent(run.trace);
  return context ? childContext(context, `stage ${stage}`) : undefined;
}
