/**
 * Metrics in the Prometheus text format, with nothing between the server and the page it
 * serves: a metric is declared once, with its label names; a series is one combination of
 * values; the page is written when it is asked for.
 */

export type MetricType = "counter" | "gauge" | "histogram" | "summary";

export interface MetricDefinition<L extends string = string> {
  name: string;
  type: MetricType;
  /** One sentence for whoever reads the page, or the guide. */
  help: string;
  labels: readonly L[];
  /** Upper bounds of a histogram's buckets, ascending. */
  buckets?: readonly number[];
  /** Which process serves it, for the guide. */
  by: string;
}

/** Bounds, in seconds, for things that take from a few milliseconds to ten minutes. */
export const SECONDS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600] as const;

type Values<L extends string> = { readonly [K in L]: string };

/** Separates the values of a series' labels in its key. It is in no value: values that hold it are cleaned of it. */
const SEPARATOR = "\u0001";

abstract class Metric<L extends string, S> {
  protected readonly series = new Map<string, { values: string[]; state: S }>();

  constructor(
    protected readonly registry: Registry,
    readonly definition: MetricDefinition<L>,
  ) {}

  protected abstract fresh(): S;
  abstract lines(): string[];

  protected at(labels: Values<L>): S {
    const values = this.definition.labels.map((name) => String(labels[name] ?? "").replaceAll(SEPARATOR, ""));
    const key = values.join(SEPARATOR);
    let entry = this.series.get(key);
    if (!entry) {
      entry = { values, state: this.fresh() };
      this.series.set(key, entry);
    }
    return entry.state;
  }

  /** Forget every series: for what is read anew each time the page is asked for. */
  clear(): void {
    this.series.clear();
  }

  get size(): number {
    return this.series.size;
  }

  protected labelText(values: readonly string[], extra?: [string, string]): string {
    const pairs = this.definition.labels.map((name, index) => `${name}="${escapeValue(values[index] ?? "")}"`);
    if (extra) pairs.push(`${extra[0]}="${escapeValue(extra[1])}"`);
    return pairs.length === 0 ? "" : `{${pairs.join(",")}}`;
  }
}

export class Counter<L extends string = never> extends Metric<L, { value: number }> {
  protected fresh() {
    return { value: 0 };
  }

  inc(labels: Values<L>, by = 1): void {
    if (!this.registry.enabled || !(by > 0)) return;
    this.at(labels).value += by;
  }

  /** Have the series, at zero, before anything was counted. */
  touch(labels: Values<L>): void {
    if (this.registry.enabled) this.at(labels);
  }

  /** For a count that something else keeps — the processor time of this process, say. */
  setTo(labels: Values<L>, value: number): void {
    if (!this.registry.enabled) return;
    this.at(labels).value = value;
  }

  lines(): string[] {
    return [...this.series.values()].map((entry) => `${this.definition.name}${this.labelText(entry.values)} ${format(entry.state.value)}`);
  }
}

export class Gauge<L extends string = never> extends Metric<L, { value: number }> {
  protected fresh() {
    return { value: 0 };
  }

  set(labels: Values<L>, value: number): void {
    if (!this.registry.enabled) return;
    this.at(labels).value = value;
  }

  lines(): string[] {
    return [...this.series.values()].map((entry) => `${this.definition.name}${this.labelText(entry.values)} ${format(entry.state.value)}`);
  }
}

/** A count and a sum: an average and a rate, at two series for each combination of labels. */
export class Summary<L extends string = never> extends Metric<L, { count: number; sum: number }> {
  protected fresh() {
    return { count: 0, sum: 0 };
  }

  observe(labels: Values<L>, value: number): void {
    if (!this.registry.enabled || !Number.isFinite(value)) return;
    const state = this.at(labels);
    state.count++;
    state.sum += value;
  }

  lines(): string[] {
    const { name } = this.definition;
    return [...this.series.values()].flatMap((entry) => [
      `${name}_sum${this.labelText(entry.values)} ${format(entry.state.sum)}`,
      `${name}_count${this.labelText(entry.values)} ${format(entry.state.count)}`,
    ]);
  }
}

export class Histogram<L extends string = never> extends Metric<L, { buckets: number[]; count: number; sum: number }> {
  private readonly bounds: readonly number[];

  constructor(registry: Registry, definition: MetricDefinition<L>) {
    super(registry, definition);
    this.bounds = definition.buckets ?? SECONDS;
  }

  protected fresh() {
    return { buckets: this.bounds.map(() => 0), count: 0, sum: 0 };
  }

  observe(labels: Values<L>, value: number): void {
    if (!this.registry.enabled || !Number.isFinite(value)) return;
    const state = this.at(labels);
    state.count++;
    state.sum += value;
    for (let index = 0; index < this.bounds.length; index++) {
      if (value <= (this.bounds[index] as number)) {
        (state.buckets[index] as number)++;
        break;
      }
    }
  }

  lines(): string[] {
    const { name } = this.definition;
    return [...this.series.values()].flatMap((entry) => {
      // A bucket of the page counts everything at or under its bound.
      let running = 0;
      const out = this.bounds.map((bound, index) => {
        running += entry.state.buckets[index] as number;
        return `${name}_bucket${this.labelText(entry.values, ["le", format(bound)])} ${format(running)}`;
      });
      out.push(`${name}_bucket${this.labelText(entry.values, ["le", "+Inf"])} ${format(entry.state.count)}`);
      out.push(`${name}_sum${this.labelText(entry.values)} ${format(entry.state.sum)}`);
      out.push(`${name}_count${this.labelText(entry.values)} ${format(entry.state.count)}`);
      return out;
    });
  }
}

export type MetricOf<D extends MetricDefinition> = D["type"] extends "counter"
  ? Counter<D["labels"][number]>
  : D["type"] extends "gauge"
    ? Gauge<D["labels"][number]>
    : D["type"] extends "histogram"
      ? Histogram<D["labels"][number]>
      : Summary<D["labels"][number]>;

export class Registry {
  private readonly metrics = new Map<string, Metric<string, unknown>>();
  private readonly collectors: Array<() => void | Promise<void>> = [];

  /** A registry that is not enabled keeps nothing: every call on its metrics returns at once. */
  constructor(readonly enabled: boolean) {}

  add<D extends MetricDefinition>(definition: D): MetricOf<D> {
    if (this.metrics.has(definition.name)) throw new Error(`The metric ${definition.name} is declared twice`);
    const metric =
      definition.type === "counter"
        ? new Counter(this, definition)
        : definition.type === "gauge"
          ? new Gauge(this, definition)
          : definition.type === "histogram"
            ? new Histogram(this, definition)
            : new Summary(this, definition);
    this.metrics.set(definition.name, metric as Metric<string, unknown>);
    // A count of something that has not happened yet is zero, not absent: a rate over it is
    // then right from the first event on.
    if (this.enabled && definition.type === "counter" && definition.labels.length === 0) (metric as Counter).touch({});
    return metric as unknown as MetricOf<D>;
  }

  /** Something to do each time the page is asked for, before it is written: read what is only known then. */
  onCollect(collector: () => void | Promise<void>): void {
    if (this.enabled) this.collectors.push(collector);
  }

  /** The number of series held, for tests of what makes it grow. */
  get size(): number {
    let size = 0;
    for (const metric of this.metrics.values()) size += metric.size;
    return size;
  }

  /** The page: every metric that has a series, in the text format. */
  async render(onError?: (error: Error) => void): Promise<string> {
    for (const collector of this.collectors) {
      try {
        await collector();
      } catch (error) {
        // What could not be read is left out of this page; the rest of it is still true.
        onError?.(error as Error);
      }
    }
    const out: string[] = [];
    for (const metric of [...this.metrics.values()].sort((a, b) => a.definition.name.localeCompare(b.definition.name))) {
      const lines = metric.lines();
      if (lines.length === 0) continue;
      out.push(`# HELP ${metric.definition.name} ${escapeHelp(metric.definition.help)}`);
      out.push(`# TYPE ${metric.definition.name} ${metric.definition.type}`);
      out.push(...lines);
    }
    return out.length === 0 ? "" : `${out.join("\n")}\n`;
  }
}

function format(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "+Inf";
  if (value === Number.NEGATIVE_INFINITY) return "-Inf";
  return String(value);
}

const escapeHelp = (text: string) => text.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
const escapeValue = (text: string) => text.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');

export const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
