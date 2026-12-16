/** The geometry of the UI's charts, apart from the drawing, so that it can be tested without a browser. */

export interface Point {
  day: string;
  value: number | null;
}

export interface Frame {
  width: number;
  height: number;
  /** Room for the axis labels. */
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface Plotted {
  day: string;
  value: number;
  x: number;
  y: number;
}

export interface TrendGeometry {
  /** One path per unbroken stretch of days. */
  lines: string[];
  /** The same stretches, closed down to the baseline, for the wash under the line. */
  areas: string[];
  /** Every day that has a value. */
  points: Plotted[];
  /** Stretches of a single day: nothing to join, so they are drawn as dots. */
  lonely: Plotted[];
  /** Horizontal rules, with the value each stands for. */
  ticks: Array<{ value: number; y: number }>;
  /** The days named under the axis. */
  dayTicks: Array<{ day: string; x: number }>;
  xOf(day: string): number;
  yOf(value: number): number;
  plot: { left: number; right: number; top: number; bottom: number };
}

const DAY_MS = 86_400_000;
const dayNumber = (day: string): number => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);

/** Whole days from one calendar day to another. */
export const daysApart = (from: string, to: string): number => dayNumber(to) - dayNumber(from);

const round = (value: number): number => Math.round(value * 10) / 10;

/**
 * A line over calendar days. A day without a value — no run completed that day — breaks the
 * line rather than being bridged: the gap is information.
 */
export function trendGeometry(series: Point[], frame: Frame, range: { min: number; max: number } = { min: 0, max: 100 }): TrendGeometry {
  const plot = { left: frame.left, right: frame.width - frame.right, top: frame.top, bottom: frame.height - frame.bottom };
  const days = series.map((point) => point.day).sort();
  const first = days[0];
  const last = days[days.length - 1];
  const span = first !== undefined && last !== undefined ? Math.max(1, daysApart(first, last)) : 1;
  const xOf = (day: string): number =>
    first === undefined || first === last
      ? (plot.left + plot.right) / 2
      : round(plot.left + (daysApart(first, day) / span) * (plot.right - plot.left));
  const yOf = (value: number): number =>
    round(
      plot.bottom - ((Math.min(range.max, Math.max(range.min, value)) - range.min) / (range.max - range.min)) * (plot.bottom - plot.top),
    );

  const points: Plotted[] = series
    .filter((point): point is { day: string; value: number } => point.value !== null && Number.isFinite(point.value))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
    .map((point) => ({ day: point.day, value: point.value, x: xOf(point.day), y: yOf(point.value) }));

  const stretches: Plotted[][] = [];
  for (const point of points) {
    const current = stretches[stretches.length - 1];
    const previous = current?.[current.length - 1];
    if (current && previous && daysApart(previous.day, point.day) === 1) current.push(point);
    else stretches.push([point]);
  }
  const path = (stretch: Plotted[]) => stretch.map((point, index) => `${index === 0 ? "M" : "L"}${point.x} ${point.y}`).join(" ");
  const joined = stretches.filter((stretch) => stretch.length > 1);
  const lines = joined.map(path);
  const areas = joined.map(
    (stretch) =>
      `${path(stretch)} L${(stretch[stretch.length - 1] as Plotted).x} ${plot.bottom} L${(stretch[0] as Plotted).x} ${plot.bottom} Z`,
  );
  const lonely = stretches.filter((stretch) => stretch.length === 1).map((stretch) => stretch[0] as Plotted);

  const steps = 4;
  const ticks = Array.from({ length: steps + 1 }, (_unused, index) => {
    const value = range.min + ((range.max - range.min) * index) / steps;
    return { value, y: yOf(value) };
  });
  // As many day labels as fit without touching: about one per 90 pixels.
  const wanted = Math.max(2, Math.min(6, Math.floor((plot.right - plot.left) / 90)));
  const dayTicks: Array<{ day: string; x: number }> = [];
  if (first !== undefined && last !== undefined) {
    if (first === last) dayTicks.push({ day: first, x: xOf(first) });
    else {
      const every = Math.max(1, Math.ceil(span / (wanted - 1)));
      for (let offset = 0; offset <= span; offset += every) {
        const day = new Date((dayNumber(first) + offset) * DAY_MS).toISOString().slice(0, 10);
        dayTicks.push({ day, x: xOf(day) });
      }
    }
  }
  return { lines, areas, points, lonely, ticks, dayTicks, xOf, yOf, plot };
}

/** The point nearest to a horizontal position: what a pointer over the plot is asking about. */
export function nearest(points: Plotted[], x: number): number {
  let best = -1;
  let distance = Infinity;
  points.forEach((point, index) => {
    const away = Math.abs(point.x - x);
    if (away < distance) {
      distance = away;
      best = index;
    }
  });
  return best;
}

export interface Segment {
  key: string;
  count: number;
  share: number;
  x: number;
  width: number;
  /** Whether a short label fits inside the block. */
  labelled: boolean;
}

/**
 * One whole split into parts, left to right: each part as wide as its share, with a gap of the
 * surface between neighbours. A part of nothing draws nothing.
 */
export function segments(parts: Array<{ key: string; count: number }>, width: number, gap = 2, labelWidth = 44): Segment[] {
  const present = parts.filter((part) => part.count > 0);
  const total = present.reduce((sum, part) => sum + part.count, 0);
  if (total === 0) return [];
  const room = width - gap * (present.length - 1);
  let x = 0;
  return present.map((part) => {
    const share = part.count / total;
    const segment = {
      key: part.key,
      count: part.count,
      share,
      x: round(x),
      width: round(share * room),
      labelled: share * room >= labelWidth,
    };
    x += share * room + gap;
    return segment;
  });
}
