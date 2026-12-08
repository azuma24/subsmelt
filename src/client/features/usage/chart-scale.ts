/** Round a positive step up to 1, 2, 2.5 or 5 times a power of ten. */
function niceStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / power;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * power;
}

/** Y-axis ticks from 0 to a clean ceiling at or above `max`, about `count` intervals. */
export function niceTicks(max: number, count = 3): number[] {
  if (!(max > 0)) return [0, 1];
  const step = niceStep(max / count);
  const top = Math.ceil(max / step) * step;
  const intervals = Math.round(top / step);
  return Array.from({ length: intervals + 1 }, (_, i) => Number((i * step).toPrecision(12)));
}

/** An x-axis label: the bar it names, and where its text is anchored. */
export interface AxisLabel {
  index: number;
  x: number;
  anchor: "start" | "middle" | "end";
}

/**
 * X-axis labels that never touch, on every `stride`-th bar back from the
 * newest, so the newest is always labelled and the spacing is even. The stride
 * is the smallest that keeps each label `gap` px clear of the next. A label
 * that would spill past either end of the plot is pulled inside it, and the
 * spacing counts it where it is drawn.
 */
export function placeAxisLabels(
  centers: readonly number[],
  widths: readonly number[],
  plot: { left: number; right: number },
  gap: number,
): AxisLabel[] {
  for (let stride = 1; stride < centers.length; stride++) {
    const placed = labelsEvery(stride, centers, widths, plot, gap);
    if (placed) return placed;
  }
  return labelsEvery(Math.max(1, centers.length), centers, widths, plot, gap) ?? [];
}

function labelsEvery(
  stride: number,
  centers: readonly number[],
  widths: readonly number[],
  plot: { left: number; right: number },
  gap: number,
): AxisLabel[] | null {
  const placed: AxisLabel[] = [];
  let nextStart = Number.POSITIVE_INFINITY;
  for (let index = centers.length - 1; index >= 0; index -= stride) {
    const width = widths[index];
    const center = centers[index];
    const anchor = center - width / 2 < plot.left ? "start" : center + width / 2 > plot.right ? "end" : "middle";
    const start = anchor === "start" ? plot.left : anchor === "end" ? plot.right - width : center - width / 2;
    if (start + width + gap > nextStart) return null;
    placed.unshift({ index, x: anchor === "start" ? plot.left : anchor === "end" ? plot.right : center, anchor });
    nextStart = start;
  }
  return placed;
}

let measuring: CanvasRenderingContext2D | null | undefined;
/** An average text-xs glyph, where there is no canvas to measure with. */
const AVERAGE_GLYPH_PX = 7;

/**
 * How wide each label renders in the axis font (the text-xs token in the
 * page's family). A server render has no canvas and assumes an average glyph.
 */
export function axisLabelWidths(texts: readonly string[]): number[] {
  if (measuring === undefined)
    measuring = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  if (!measuring) return texts.map((text) => text.length * AVERAGE_GLYPH_PX);
  const size = getComputedStyle(document.documentElement).getPropertyValue("--text-xs").trim();
  measuring.font = `${size} ${getComputedStyle(document.body).fontFamily}`;
  const context = measuring;
  return texts.map((text) => context.measureText(text).width);
}

/** A bar with its data end (the top) rounded and its baseline square. */
export function topRoundedBar(x: number, y: number, w: number, h: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, w / 2, h));
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

const trim = (n: number, digits: number) => String(Number(n.toFixed(digits)));

/** Axis token label: 0, 950, 12k, 2.5k, 1.2M. */
export function axisTokens(v: number): string {
  if (v >= 1_000_000) return `${trim(v / 1_000_000, 2)}M`;
  if (v >= 1_000) return `${trim(v / 1_000, 1)}k`;
  return trim(v, 0);
}

/** Axis dollar label: $0, $0.005, $0.25, $12. */
export function axisCost(v: number): string {
  if (v === 0) return "$0";
  if (v < 0.01) return `$${trim(v, 4)}`;
  if (v < 100) return `$${v.toFixed(2)}`;
  return `$${trim(v, 0)}`;
}
