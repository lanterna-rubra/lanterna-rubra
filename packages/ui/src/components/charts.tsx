/** The UI's charts. Each has a table of the same figures beside it: nothing is readable only by hovering. */
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";

import { nearest, type Point, segments, trendGeometry } from "../lib/chart.ts";
import { formatDay } from "../lib/format.ts";

const FRAME = { height: 240, left: 40, right: 16, top: 16, bottom: 28 };

let fades = 0;

export interface Marker {
  day: string;
  label: string;
}

/**
 * One measure over calendar days: a line, broken where a day has no value. A pointer over the
 * plot, or the arrow keys when it has focus, reads the nearest day.
 */
export function TrendChart(props: {
  label: string;
  points: Point[];
  /** What the value is called in the readout and the table: "Score". */
  measure: string;
  format: (value: number) => string;
  max?: number;
  /** Things that happened on a day: a tick under the plot, listed under the chart. */
  markers?: Marker[];
}) {
  const [width, setWidth] = createSignal(640);
  const [active, setActive] = createSignal<number | null>(null);
  const fade = `chart-fade-${++fades}`;
  const geometry = createMemo(() => trendGeometry(props.points, { ...FRAME, width: width() }, { min: 0, max: props.max ?? 100 }));
  const current = createMemo(() => {
    const index = active();
    return index === null ? undefined : geometry().points[index];
  });
  const markersByDay = createMemo(() => {
    const byDay = new Map<string, string[]>();
    for (const marker of props.markers ?? []) byDay.set(marker.day, [...(byDay.get(marker.day) ?? []), marker.label]);
    return byDay;
  });
  const visibleMarkers = createMemo(() => {
    const days = props.points.map((point) => point.day).sort();
    const first = days[0];
    const last = days[days.length - 1];
    return [...markersByDay().keys()].filter((day) => first !== undefined && last !== undefined && day >= first && day <= last).sort();
  });

  const measure = (element: HTMLDivElement) => {
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect.width;
      if (box && Math.abs(box - width()) > 1) setWidth(Math.max(280, Math.round(box)));
    });
    observer.observe(element);
  };
  const point = (event: PointerEvent) => {
    const box = (event.currentTarget as SVGSVGElement).getBoundingClientRect();
    const index = nearest(geometry().points, event.clientX - box.left);
    setActive(index === -1 ? null : index);
  };
  const step = (event: KeyboardEvent) => {
    const count = geometry().points.length;
    if (count === 0) return;
    const from = active() ?? count - 1;
    const to =
      event.key === "ArrowLeft"
        ? Math.max(0, from - 1)
        : event.key === "ArrowRight"
          ? Math.min(count - 1, from + 1)
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? count - 1
              : undefined;
    if (to === undefined) return;
    event.preventDefault();
    setActive(to);
  };
  // The readout stays inside the plot: it flips to the left of the hairline near the right edge.
  const readout = () => {
    const at = current();
    if (!at) return undefined;
    const boxWidth = 150;
    const x = at.x + 10 + boxWidth > geometry().plot.right ? at.x - 10 - boxWidth : at.x + 10;
    return { x, y: geometry().plot.top + 4, width: boxWidth, marks: markersByDay().get(at.day)?.length ?? 0 };
  };

  return (
    <figure class="chart">
      <Show
        when={geometry().points.length > 0}
        fallback={<p class="muted">There is no day with a value in this period yet. The first completed run of a day adds one.</p>}
      >
        <div class="chart-plot" ref={measure}>
          <svg
            width={width()}
            height={FRAME.height}
            viewBox={`0 0 ${width()} ${FRAME.height}`}
            role="group"
            aria-label={`${props.label}. Use the left and right arrow keys to read each day.`}
            tabindex="0"
            onPointerMove={point}
            onPointerLeave={() => setActive(null)}
            onKeyDown={step}
            onBlur={() => setActive(null)}
            onFocus={() => setActive(geometry().points.length - 1)}
          >
            <defs>
              <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
                <stop class="chart-fade" offset="0" stop-opacity="0.22" />
                <stop class="chart-fade" offset="1" stop-opacity="0" />
              </linearGradient>
            </defs>
            <For each={geometry().ticks}>
              {(tick) => (
                <>
                  <line class="chart-grid" x1={geometry().plot.left} x2={geometry().plot.right} y1={tick.y} y2={tick.y} />
                  <text class="chart-tick" x={geometry().plot.left - 8} y={tick.y + 4} text-anchor="end">
                    {props.format(tick.value)}
                  </text>
                </>
              )}
            </For>
            <line
              class="chart-axis"
              x1={geometry().plot.left}
              x2={geometry().plot.right}
              y1={geometry().plot.bottom}
              y2={geometry().plot.bottom}
            />
            <For each={geometry().dayTicks}>
              {(tick, index) => (
                <text
                  class="chart-tick"
                  x={tick.x}
                  y={FRAME.height - 8}
                  text-anchor={index() === 0 ? "start" : index() === geometry().dayTicks.length - 1 ? "end" : "middle"}
                >
                  {formatDay(tick.day).replace(/ \d{4}$/, "")}
                </text>
              )}
            </For>
            <For each={geometry().areas}>{(path) => <path class="chart-area" d={path} fill={`url(#${fade})`} />}</For>
            <For each={geometry().lines}>{(path) => <path class="chart-line" d={path} />}</For>
            <For each={geometry().lonely}>{(dot) => <circle class="chart-dot" cx={dot.x} cy={dot.y} r="4" />}</For>
            <For each={visibleMarkers()}>
              {(day) => <path class="chart-marker" d={`M${geometry().xOf(day)} ${geometry().plot.bottom + 1} l-4 7 h8 z`} />}
            </For>
            <Show when={current()}>
              {(at) => (
                <g class="chart-readout" aria-hidden="true">
                  <line class="chart-crosshair" x1={at().x} x2={at().x} y1={geometry().plot.top} y2={geometry().plot.bottom} />
                  <circle class="chart-dot" cx={at().x} cy={at().y} r="5" />
                  <Show when={readout()}>
                    {(box) => (
                      <g transform={`translate(${box().x} ${box().y})`}>
                        <rect class="chart-tip" width={box().width} height={box().marks > 0 ? 62 : 46} rx="8" />
                        <text class="chart-tip-value" x="10" y="20">
                          {props.format(at().value)}
                        </text>
                        <text class="chart-tip-label" x="10" y="37">
                          {props.measure} · {formatDay(at().day)}
                        </text>
                        <Show when={box().marks > 0}>
                          <text class="chart-tip-label" x="10" y="53">
                            {box().marks === 1 ? "1 change this day" : `${box().marks} changes this day`}
                          </text>
                        </Show>
                      </g>
                    )}
                  </Show>
                </g>
              )}
            </Show>
          </svg>
        </div>
        <p class="visually-hidden" aria-live="polite">
          {current() ? `${formatDay(current()?.day)}: ${props.measure} ${props.format(current()?.value ?? 0)}` : ""}
        </p>
        <Show when={visibleMarkers().length > 0}>
          <details class="chart-details">
            <summary>
              <span class="chart-marker-key" aria-hidden="true">
                ▲
              </span>{" "}
              {visibleMarkers().length === 1 ? "1 day" : `${visibleMarkers().length} days`} with changes in the control repo
            </summary>
            <ul class="plain-list">
              <For each={visibleMarkers()}>
                {(day) => (
                  <li>
                    <strong>{formatDay(day)}</strong> — {(markersByDay().get(day) ?? []).join("; ")}
                  </li>
                )}
              </For>
            </ul>
          </details>
        </Show>
        <details class="chart-details">
          <summary>Show as a table</summary>
          <table class="table table-compact">
            <caption class="visually-hidden">{props.label}</caption>
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col" class="numeric">
                  {props.measure}
                </th>
              </tr>
            </thead>
            <tbody>
              <For each={[...geometry().points].reverse()}>
                {(row) => (
                  <tr>
                    <td>{formatDay(row.day)}</td>
                    <td class="numeric">{props.format(row.value)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </details>
      </Show>
    </figure>
  );
}

const GRADES = ["A", "B", "C", "D", "F"] as const;

/** How many repositories have each grade: one bar split into five, with the same counts beside it. */
export function GradeBar(props: { grades: Record<string, number>; unscored: number }) {
  const [width, setWidth] = createSignal(640);
  const parts = createMemo(() =>
    segments(
      GRADES.map((grade) => ({ key: grade, count: props.grades[grade] ?? 0 })),
      width(),
    ),
  );
  const scored = () => GRADES.reduce((sum, grade) => sum + (props.grades[grade] ?? 0), 0);
  const measure = (element: HTMLDivElement) => {
    new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect.width;
      if (box && Math.abs(box - width()) > 1) setWidth(Math.max(200, Math.round(box)));
    }).observe(element);
  };
  const summary = () =>
    `${GRADES.map((grade) => `${grade}: ${props.grades[grade] ?? 0}`).join(", ")}${props.unscored > 0 ? `, not scored: ${props.unscored}` : ""}`;
  return (
    <figure class="chart">
      <Show when={scored() > 0} fallback={<p class="muted">No repository has a score yet.</p>}>
        <div ref={measure}>
          <svg width={width()} height="32" viewBox={`0 0 ${width()} 32`} role="img" aria-label={`Repositories by grade. ${summary()}`}>
            <For each={parts()}>
              {(part) => (
                <g>
                  <title>{`Grade ${part.key}: ${part.count} (${Math.round(part.share * 100)}%)`}</title>
                  <rect class={`grade-fill-${part.key.toLowerCase()}`} x={part.x} y="0" width={part.width} height="32" rx="6" />
                  <Show when={part.labelled}>
                    <text class={`grade-ink-${part.key.toLowerCase()}`} x={part.x + 9} y="21">
                      {Math.round(part.share * 100)}%
                    </text>
                  </Show>
                </g>
              )}
            </For>
          </svg>
        </div>
      </Show>
      <ul class="legend">
        <For each={GRADES}>
          {(grade) => (
            <li>
              <svg width="12" height="12" aria-hidden="true">
                <rect class={`grade-fill-${grade.toLowerCase()}`} width="12" height="12" rx="3" />
              </svg>
              <strong>{grade}</strong>
              <span class="legend-count">{(props.grades[grade] ?? 0).toLocaleString("en")}</span>
            </li>
          )}
        </For>
        <Show when={props.unscored > 0}>
          <li class="muted">
            <span>Not scored</span>
            <span class="legend-count">{props.unscored.toLocaleString("en")}</span>
          </li>
        </Show>
      </ul>
    </figure>
  );
}

/** A share of a whole as a thin bar beside its number. */
export function Meter(props: { share: number | null; label: string }) {
  return (
    <Show when={props.share !== null} fallback={<span class="muted">—</span>}>
      <svg class="meter" width="72" height="6" viewBox="0 0 72 6" role="img" aria-label={props.label}>
        <rect class="meter-track" width="72" height="6" rx="3" />
        <rect class="meter-fill" width={Math.max(0, Math.min(72, (props.share ?? 0) * 72))} height="6" rx="3" />
      </svg>
    </Show>
  );
}

const RING = { size: 148, stroke: 10 };

/**
 * A score out of 100 as a ring around its number. The number is the content — it is what the
 * caller puts inside — and the ring only repeats it.
 */
export function ScoreRing(props: { score: number | null | undefined; children: JSX.Element }) {
  const radius = (RING.size - RING.stroke) / 2;
  const around = 2 * Math.PI * radius;
  const share = () => Math.max(0, Math.min(1, (props.score ?? 0) / 100));
  return (
    <span class="ring">
      <svg width={RING.size} height={RING.size} viewBox={`0 0 ${RING.size} ${RING.size}`} aria-hidden="true">
        <circle class="ring-track" cx={RING.size / 2} cy={RING.size / 2} r={radius} stroke-width={RING.stroke} />
        <Show when={props.score !== null && props.score !== undefined && share() > 0}>
          <circle
            class="ring-value"
            cx={RING.size / 2}
            cy={RING.size / 2}
            r={radius}
            stroke-width={RING.stroke}
            stroke-dasharray={`${share() * around} ${around}`}
            transform={`rotate(-90 ${RING.size / 2} ${RING.size / 2})`}
          />
        </Show>
      </svg>
      {props.children}
    </span>
  );
}
