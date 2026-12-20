/**
 * A reader of the Prometheus text format that owes nothing to the code that writes it: the
 * tests read the metrics page the way a scraper would, and fail on a line a scraper would
 * refuse.
 */
import type { FinishedSpan, SpanSink } from "../src/telemetry/index.ts";

export interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

export interface MetricsPage {
  /** The type of each metric family, by its name. */
  types: Map<string, string>;
  help: Map<string, string>;
  samples: Sample[];
  /** The value of the one series with exactly these labels; undefined when there is none. */
  value(name: string, labels?: Record<string, string>): number | undefined;
  /** The sum over every series of a name whose labels include these. */
  sum(name: string, labels?: Record<string, string>): number;
  /** Every series of a name. */
  of(name: string): Sample[];
}

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SUFFIXES: Record<string, string[]> = {
  histogram: ["_bucket", "_sum", "_count"],
  summary: ["_sum", "_count"],
  counter: [""],
  gauge: [""],
};

function number(text: string, line: string): number {
  if (text === "+Inf") return Number.POSITIVE_INFINITY;
  if (text === "-Inf") return Number.NEGATIVE_INFINITY;
  if (text === "NaN") return Number.NaN;
  if (!/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(text)) throw new Error(`not a number in: ${line}`);
  return Number(text);
}

function labelsOf(text: string, line: string): Record<string, string> {
  const labels: Record<string, string> = {};
  let rest = text;
  while (rest !== "") {
    const equals = rest.indexOf("=");
    const name = rest.slice(0, equals);
    if (equals <= 0 || !LABEL.test(name) || rest[equals + 1] !== '"') throw new Error(`not a label in: ${line}`);
    let value = "";
    let index = equals + 2;
    for (; ; index++) {
      const char = rest[index];
      if (char === undefined || char === "\n") throw new Error(`a label value that does not end in: ${line}`);
      if (char === '"') break;
      if (char === "\\") {
        const next = rest[++index];
        if (next === "n") value += "\n";
        else if (next === "\\" || next === '"') value += next;
        else throw new Error(`an escape that is none in: ${line}`);
      } else value += char;
    }
    if (name in labels) throw new Error(`a label twice in: ${line}`);
    labels[name] = value;
    rest = rest.slice(index + 1);
    if (rest.startsWith(",")) rest = rest.slice(1);
    else if (rest !== "") throw new Error(`labels that are not separated in: ${line}`);
  }
  return labels;
}

export function parseMetrics(text: string): MetricsPage {
  const types = new Map<string, string>();
  const help = new Map<string, string>();
  const samples: Sample[] = [];
  const seen = new Set<string>();
  if (text !== "" && !text.endsWith("\n")) throw new Error("the page does not end with a line break");
  for (const line of text.split("\n").slice(0, -1)) {
    if (line.startsWith("# HELP ")) {
      const [, name, words] = /^# HELP (\S+) (.*)$/.exec(line) ?? [];
      if (name === undefined || !NAME.test(name) || help.has(name)) throw new Error(`bad or repeated help: ${line}`);
      help.set(name, words as string);
      continue;
    }
    if (line.startsWith("# TYPE ")) {
      const [, name, type] = /^# TYPE (\S+) (counter|gauge|histogram|summary)$/.exec(line) ?? [];
      if (name === undefined || !NAME.test(name) || types.has(name)) throw new Error(`bad or repeated type: ${line}`);
      types.set(name, type as string);
      continue;
    }
    const match = /^([^\s{]+)(?:\{(.*)\})? (\S+)$/.exec(line);
    if (!match || !NAME.test(match[1] as string)) throw new Error(`not a sample: ${line}`);
    const name = match[1] as string;
    const labels = labelsOf(match[2] ?? "", line);
    // A sample belongs to a family that was declared before it, under one of the names its type allows.
    const family = [...types.keys()].find((candidate) =>
      (SUFFIXES[types.get(candidate) as string] ?? []).some((suffix) => candidate + suffix === name),
    );
    if (family === undefined) throw new Error(`a sample of no declared metric: ${line}`);
    if (!help.has(family)) throw new Error(`a metric without help: ${family}`);
    const key = `${name}{${Object.entries(labels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, value]) => `${label}=${JSON.stringify(value)}`)
      .join(",")}}`;
    if (seen.has(key)) throw new Error(`a series twice: ${line}`);
    seen.add(key);
    samples.push({ name, labels, value: number(match[3] as string, line) });
  }
  const includes = (sample: Sample, labels: Record<string, string>) =>
    Object.entries(labels).every(([name, value]) => sample.labels[name] === value);
  return {
    types,
    help,
    samples,
    of: (name) => samples.filter((sample) => sample.name === name),
    value: (name, labels = {}) =>
      samples.find(
        (sample) => sample.name === name && Object.keys(sample.labels).length === Object.keys(labels).length && includes(sample, labels),
      )?.value,
    sum: (name, labels = {}) =>
      samples.filter((sample) => sample.name === name && includes(sample, labels)).reduce((total, sample) => total + sample.value, 0),
  };
}

/** A sink that keeps what it is handed, for tests that read spans without a collector. */
export function memorySink(): SpanSink & { spans: FinishedSpan[] } {
  const spans: FinishedSpan[] = [];
  return { spans, add: (span) => void spans.push(span) };
}

/** One span as a collector received it, with its attributes as a plain record. */
export interface ReceivedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  start: bigint;
  end: bigint;
  attributes: Record<string, string | number | boolean>;
  events: Array<{ name: string; attributes: Record<string, string | number | boolean> }>;
  error?: string;
  /** The attributes of the resource that sent it. */
  resource: Record<string, string | number | boolean>;
}

type Sent = Array<{ key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean } }>;
const plain = (attributes: Sent | undefined) =>
  Object.fromEntries(
    (attributes ?? []).map((item) => [
      item.key,
      item.value.stringValue ??
        (item.value.intValue !== undefined ? Number(item.value.intValue) : (item.value.doubleValue ?? item.value.boolValue ?? "")),
    ]),
  );

/**
 * A stand-in collector: a loopback listener that takes OTLP over HTTP as JSON and keeps what it
 * is sent. `answer` lets a test make it fail, or be slow.
 */
export function standInCollector(answer?: (request: Request) => Response | Promise<Response> | undefined): {
  url: string;
  spans: ReceivedSpan[];
  /** Every body, as text: what left the installation this way. */
  bodies: string[];
  requests: number;
  stop(): Promise<void>;
} {
  const spans: ReceivedSpan[] = [];
  const bodies: string[] = [];
  const state = { requests: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      state.requests++;
      const refused = await answer?.(request);
      if (refused) return refused;
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/traces") return new Response("no", { status: 404 });
      if (request.headers.get("content-type") !== "application/json") return new Response("no", { status: 415 });
      const text = await request.text();
      bodies.push(text);
      for (const resource of JSON.parse(text).resourceSpans ?? []) {
        for (const scope of resource.scopeSpans ?? []) {
          for (const span of scope.spans ?? []) {
            spans.push({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
              name: span.name,
              kind: span.kind,
              start: BigInt(span.startTimeUnixNano),
              end: BigInt(span.endTimeUnixNano),
              attributes: plain(span.attributes),
              events: (span.events ?? []).map((event: { name: string; attributes?: Sent }) => ({
                name: event.name,
                attributes: plain(event.attributes),
              })),
              ...(span.status?.code === 2 ? { error: span.status.message ?? "" } : {}),
              resource: plain(resource.resource?.attributes),
            });
          }
        }
      }
      return Response.json({});
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    spans,
    bodies,
    get requests() {
      return state.requests;
    },
    stop: async () => void (await server.stop(true)),
  };
}
