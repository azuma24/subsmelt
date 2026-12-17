import { LOG_LEVELS, type LogBucket, type LogCounts, type LogLevel, type LogProblem } from "../../types";

/** Stack order, baseline up: errors sit on the axis, where their height reads most exactly. */
export const STACK_ORDER: readonly LogLevel[] = LOG_LEVELS;

/** Marks only, never text: the chart status tokens from index.css. */
export const LEVEL_FILL: Record<LogLevel, string> = {
  error: "fill-chart-error",
  warn: "fill-chart-warn",
  info: "fill-chart-info",
};
export const LEVEL_SWATCH: Record<LogLevel, string> = {
  error: "bg-chart-error",
  warn: "bg-chart-warn",
  info: "bg-chart-info",
};

const MAX_BAR = 24;
const BAR_SHARE = 0.72;
const SEGMENT_GAP = 2;

export interface ColumnSegment {
  level: LogLevel;
  y: number;
  height: number;
  /** The topmost segment carries the bar's rounded data end. */
  roundTop: boolean;
}

export interface Column {
  x: number;
  width: number;
  segments: ColumnSegment[];
}

export interface PlotBox {
  left: number;
  plotWidth: number;
  baseline: number;
  plotHeight: number;
  /** The axis maximum. */
  top: number;
}

/** Bar geometry for each bucket, levels stacked in STACK_ORDER with a surface gap between them. */
export function stackColumns(buckets: LogCounts[], { left, plotWidth, baseline, plotHeight, top }: PlotBox): Column[] {
  const band = plotWidth / Math.max(1, buckets.length);
  const width = Math.min(MAX_BAR, band * BAR_SHARE);
  return buckets.map((counts, i) => {
    const heights = STACK_ORDER.map((level) =>
      counts[level] > 0 ? Math.max(1, (counts[level] / top) * plotHeight) : 0,
    );
    const topmost = heights.reduce((last, h, k) => (h > 0 ? k : last), -1);
    const segments: ColumnSegment[] = [];
    let stackTop = baseline;
    heights.forEach((h, k) => {
      if (h === 0) return;
      // A segment resting on another gives up its bottom 2px as the gap.
      const gap = stackTop < baseline && h > SEGMENT_GAP ? SEGMENT_GAP : 0;
      const y = stackTop - h;
      stackTop = y;
      segments.push({ level: STACK_ORDER[k], y, height: h - gap, roundTop: k === topmost });
    });
    return { x: left + i * band + band / 2 - width / 2, width, segments };
  });
}

/** One category's bar as level shares of the busiest category's total, zeros left out. */
export function categorySegments(counts: LogCounts, maxTotal: number): Array<{ level: LogLevel; widthPct: number }> {
  return STACK_ORDER.filter((level) => counts[level] > 0).map((level) => ({
    level,
    widthPct: (counts[level] / Math.max(1, maxTotal)) * 100,
  }));
}

export interface Change {
  direction: "up" | "down" | "flat";
  /** Rounded percent; null when the previous period had none, so any count is new. */
  pct: number | null;
}

export function changeAgainst(current: number, previous: number): Change {
  if (current === previous) return { direction: "flat", pct: 0 };
  const direction = current > previous ? "up" : "down";
  if (previous === 0) return { direction, pct: null };
  return { direction, pct: Math.round((Math.abs(current - previous) / previous) * 100) };
}

export interface LogSlice {
  from: string;
  to: string;
}

/** What narrows the log list. Level and category also have their own controls above the list. */
export interface LogListFilter {
  level: "" | LogLevel;
  category: string;
  slice: LogSlice | null;
  problem: Pick<LogProblem, "pattern" | "sample"> | null;
}

export const EMPTY_LOG_FILTER: LogListFilter = { level: "", category: "", slice: null, problem: null };

export type ChartPick =
  | { kind: "bucket"; bucket: LogBucket }
  | { kind: "category"; category: string }
  | { kind: "problem"; problem: LogProblem };

/** The list filter after a click on a chart mark; clicking the active mark again lets go of it. */
export function applyPick(filter: LogListFilter, pick: ChartPick): LogListFilter {
  switch (pick.kind) {
    case "bucket": {
      const { start: from, end: to } = pick.bucket;
      const same = filter.slice?.from === from && filter.slice.to === to;
      return { ...filter, slice: same ? null : { from, to } };
    }
    case "category":
      return { ...filter, category: filter.category === pick.category ? "" : pick.category };
    case "problem": {
      const { pattern, sample, level } = pick.problem;
      if (filter.problem?.pattern === pattern) return { ...filter, problem: null };
      return { ...filter, level, problem: { pattern, sample } };
    }
  }
}

const HOUR_MS = 3_600_000;

/** "Dec 2, 14:00 – 15:00" for an hour in local time, "Dec 2, 2026" for a UTC day. */
export function sliceLabel({ from, to }: LogSlice, locale: string): string {
  const start = new Date(from);
  const end = new Date(to);
  if (end.getTime() - start.getTime() <= HOUR_MS) {
    const day = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(start);
    const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
    return `${day}, ${time.formatRange(start, end)}`;
  }
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(start);
}

/** "12%", "<1%" for a share too small to round up, "0%" for none. */
export function sharePct(part: number, total: number): string {
  if (part <= 0 || total <= 0) return "0%";
  const pct = Math.round((part / total) * 100);
  return pct === 0 ? "<1%" : `${pct}%`;
}

/** The bar a pointer or key picked, if the range still has it: switching to a shorter range drops it. */
export function activeBucketIndex(active: number | null, count: number): number | null {
  return active !== null && active >= 0 && active < count ? active : null;
}
