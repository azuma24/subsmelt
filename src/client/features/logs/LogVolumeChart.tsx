import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "../../i18n";
import type { LogBucket, LogSummary } from "../../types";
import { axisTokens, niceTicks, sampledLabels, topRoundedBar } from "../usage/chart-scale";
import {
  activeBucketIndex,
  LEVEL_FILL,
  LEVEL_SWATCH,
  type LogSlice,
  sliceLabel,
  STACK_ORDER,
  stackColumns,
} from "./log-charts";
import { LevelLegend } from "./LevelLegend";

const DEFAULT_WIDTH = 560;
const PLOT_HEIGHT = 120;
const MARGIN = { top: 8, right: 4, bottom: 24, left: 40 };
const BAR_RADIUS = 4;
const LABEL_GAP_PX = 56;
const TOOLTIP_WIDTH = 184;

function useContainerWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth || DEFAULT_WIDTH);
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width) || DEFAULT_WIDTH));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

interface LogVolumeChartProps {
  summary: Pick<LogSummary, "bucket" | "buckets">;
  selected: LogSlice | null;
  onPick: (bucket: LogBucket) => void;
}

/**
 * Entries per hour or day, stacked by level. Pointer and arrow keys move the
 * active bar; a click or Enter narrows the log list to it.
 */
export function LogVolumeChart({ summary, selected, onPick }: LogVolumeChartProps) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const { ref, width } = useContainerWidth();
  const [picked, setActive] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);
  const { buckets } = summary;
  const active = activeBucketIndex(picked, buckets.length);
  const title = summary.bucket === "hour" ? t("logs.overview.volumeHourly") : t("logs.overview.volumeDaily");

  const tickFormat = useMemo(
    () =>
      summary.bucket === "hour"
        ? new Intl.DateTimeFormat(i18n.language, { hour: "2-digit", minute: "2-digit" })
        : new Intl.DateTimeFormat(i18n.language, { month: "short", day: "numeric", timeZone: "UTC" }),
    [summary.bucket, i18n.language],
  );
  const labelOf = (b: LogBucket) => sliceLabel({ from: b.start, to: b.end }, i18n.language);

  const ticks = niceTicks(Math.max(0, ...buckets.map((b) => b.total)));
  const top = ticks[ticks.length - 1];
  const plotWidth = Math.max(1, width - MARGIN.left - MARGIN.right);
  const band = plotWidth / Math.max(1, buckets.length);
  const baseline = MARGIN.top + PLOT_HEIGHT;
  const height = baseline + MARGIN.bottom;
  const yOf = (v: number) => baseline - (v / top) * PLOT_HEIGHT;
  const columns = stackColumns(buckets, { left: MARGIN.left, plotWidth, baseline, plotHeight: PLOT_HEIGHT, top });
  const labels = sampledLabels(buckets.length, band, LABEL_GAP_PX);
  const selectedIndex = selected ? buckets.findIndex((b) => b.start === selected.from && b.end === selected.to) : -1;
  const focus = active ?? (selectedIndex >= 0 ? selectedIndex : null);

  const pickFromPointer = (e: PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.floor(((e.clientX - box.left) / box.width) * buckets.length);
    setActive(Math.max(0, Math.min(buckets.length - 1, i)));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const last = buckets.length - 1;
    if ((e.key === "Enter" || e.key === " ") && active !== null) {
      e.preventDefault();
      onPick(buckets[active]);
      return;
    }
    const step: Record<string, (i: number) => number> = {
      ArrowLeft: (i) => Math.max(0, i - 1),
      ArrowRight: (i) => Math.min(last, i + 1),
      Home: () => 0,
      End: () => last,
    };
    const move = step[e.key];
    if (!move) return;
    e.preventDefault();
    setActive((i) => move(i ?? last));
  };

  const peak = buckets.reduce((best, b) => (b.total > best.total ? b : best), buckets[0]);
  const summaryText = t("logs.overview.volumeSummary", {
    from: labelOf(buckets[0]),
    to: labelOf(buckets[buckets.length - 1]),
    errors: buckets.reduce((sum, b) => sum + b.error, 0).toLocaleString(),
    warnings: buckets.reduce((sum, b) => sum + b.warn, 0).toLocaleString(),
    peak: peak.total.toLocaleString(),
    peakAt: labelOf(peak),
  });
  const activeBucket = active === null ? null : buckets[active];
  const center = active === null ? 0 : MARGIN.left + active * band + band / 2;
  const tooltipLeft = Math.max(0, Math.min(width - TOOLTIP_WIDTH, center - TOOLTIP_WIDTH / 2));

  return (
    <section aria-labelledby={headingId} className="min-w-0 rounded-md border border-border bg-surface p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 id={headingId} className="text-sm font-semibold text-text">
          {title}
        </h3>
        <div className="flex flex-wrap items-center gap-4">
          <LevelLegend />
          <button
            type="button"
            aria-expanded={showTable}
            onClick={() => setShowTable((v) => !v)}
            className="min-h-touch rounded-sm px-2 text-xs font-medium text-accent hover:bg-surface-raised"
          >
            {showTable ? t("logs.overview.hideTable") : t("logs.overview.showTable")}
          </button>
        </div>
      </div>

      <div
        ref={ref}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys step through the bars and Enter picks one.
        tabIndex={0}
        role="group"
        aria-label={t("logs.overview.volumeKeyboard", { title })}
        onKeyDown={onKeyDown}
        onClick={() => active !== null && onPick(buckets[active])}
        onFocus={() => setActive((i) => i ?? buckets.length - 1)}
        onBlur={() => setActive(null)}
        className="relative cursor-pointer rounded-sm outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent"
      >
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={summaryText}>
          {ticks.map((tick) => (
            <g key={tick}>
              <line
                x1={MARGIN.left}
                x2={width - MARGIN.right}
                y1={yOf(tick)}
                y2={yOf(tick)}
                className={tick === 0 ? "stroke-border" : "stroke-border-subtle"}
                strokeWidth={1}
                shapeRendering="crispEdges"
              />
              <text
                x={MARGIN.left - 8}
                y={yOf(tick)}
                dy="0.32em"
                textAnchor="end"
                className="fill-faint font-mono text-xs tabular-nums"
              >
                {axisTokens(tick)}
              </text>
            </g>
          ))}

          {columns.map((column, i) => (
            <g
              key={buckets[i].start}
              className={`transition-opacity duration-fast ${focus !== null && focus !== i ? "opacity-40" : ""}`}
            >
              {column.segments.map((s) =>
                s.roundTop ? (
                  <path
                    key={s.level}
                    d={topRoundedBar(column.x, s.y, column.width, s.height, BAR_RADIUS)}
                    className={LEVEL_FILL[s.level]}
                  />
                ) : (
                  <rect
                    key={s.level}
                    x={column.x}
                    y={s.y}
                    width={column.width}
                    height={s.height}
                    className={LEVEL_FILL[s.level]}
                  />
                ),
              )}
            </g>
          ))}

          {labels.map((i) => {
            const x = MARGIN.left + i * band + band / 2;
            const anchor = x < MARGIN.left + 24 ? "start" : x > width - 24 ? "end" : "middle";
            return (
              <text
                key={i}
                x={anchor === "start" ? MARGIN.left : anchor === "end" ? width - MARGIN.right : x}
                y={baseline + 16}
                textAnchor={anchor}
                className="fill-faint text-xs"
              >
                {tickFormat.format(new Date(buckets[i].start))}
              </text>
            );
          })}

          {/* The whole plot is the hit target: the pointer snaps to the nearest bar. */}
          <rect
            x={MARGIN.left}
            y={MARGIN.top}
            width={plotWidth}
            height={PLOT_HEIGHT}
            fill="transparent"
            onPointerMove={pickFromPointer}
            onPointerDown={pickFromPointer}
            onPointerLeave={() => setActive(null)}
          />
        </svg>

        <div
          aria-live="polite"
          className={`pointer-events-none absolute top-0 rounded-sm border border-border bg-surface-raised px-3 py-2 shadow-2 ${activeBucket ? "" : "sr-only"}`}
          style={{ left: tooltipLeft, width: TOOLTIP_WIDTH }}
        >
          {activeBucket && (
            <>
              <div className="text-xs text-muted">{labelOf(activeBucket)}</div>
              <ul className="mt-1 space-y-1">
                {STACK_ORDER.map((level) => (
                  <li key={level} className="flex items-center gap-2 text-xs">
                    <span className={`h-0.5 w-3 rounded-full ${LEVEL_SWATCH[level]}`} aria-hidden="true" />
                    <span className="font-mono text-sm font-semibold tabular-nums text-text">
                      {activeBucket[level].toLocaleString()}
                    </span>
                    <span className="text-muted">{t(`logs.level.${level}`)}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-1 text-xs text-faint">{t("logs.overview.pickHint")}</div>
            </>
          )}
        </div>
      </div>

      {showTable && (
        <div className="mt-3 max-h-64 overflow-y-auto rounded-sm border border-border-subtle">
          <table className="w-full text-xs">
            <caption className="sr-only">{title}</caption>
            <thead className="sticky top-0 bg-surface-raised text-left text-muted">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  {t("logs.overview.time")}
                </th>
                {STACK_ORDER.map((level) => (
                  <th key={level} scope="col" className="px-3 py-2 text-right font-medium">
                    {t(`logs.level.${level}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="font-mono tabular-nums text-text">
              {[...buckets].reverse().map((b) => (
                <tr key={b.start} className="border-t border-border-subtle">
                  <th scope="row" className="px-3 py-2 text-left font-normal">
                    {labelOf(b)}
                  </th>
                  {STACK_ORDER.map((level) => (
                    <td key={level} className="px-3 py-2 text-right">
                      {b[level].toLocaleString()}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
