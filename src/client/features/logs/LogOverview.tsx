import { useState } from "react";
import { useLogSummaryQuery } from "../../hooks";
import { useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import { LOG_SUMMARY_RANGES, type LogCounts, type LogSummary, type LogSummaryRange } from "../../types";
import { Icon } from "../../ui/Icon";
import { EmptyHint } from "../../ui/primitives";
import { InlineError } from "../../ui/QueryState";
import { LogCategoryBars } from "./LogCategoryBars";
import { type ChartPick, changeAgainst, type LogListFilter } from "./log-charts";
import { LogProblems } from "./LogProblems";
import { LogVolumeChart } from "./LogVolumeChart";

const DEFAULT_RANGE: LogSummaryRange = "24h";

function RangePicker({ range, onChange }: { range: LogSummaryRange; onChange: (range: LogSummaryRange) => void }) {
  const { t } = useTranslation();
  return (
    <div
      role="group"
      aria-label={t("logs.overview.rangeLabel")}
      className="flex self-start overflow-hidden rounded-sm border border-border"
    >
      {LOG_SUMMARY_RANGES.map((r) => (
        <button
          type="button"
          key={r}
          onClick={() => onChange(r)}
          aria-pressed={range === r}
          className={`min-h-touch min-w-touch border-r border-border px-3 text-xs font-medium transition-colors last:border-r-0 ${
            range === r
              ? "bg-accent-soft text-accent"
              : "bg-surface-raised text-muted hover:bg-surface-highlight hover:text-text"
          }`}
        >
          {t(`logs.overview.range.${r}`)}
        </button>
      ))}
    </div>
  );
}

type StatKey = "error" | "warn" | "total";

function Stat({ stat, totals, previous }: { stat: StatKey; totals: LogCounts; previous: LogCounts | null }) {
  const { t } = useTranslation();
  const change = previous && changeAgainst(totals[stat], previous[stat]);
  // More errors or warnings is bad news; more entries overall is neither.
  const tone =
    !change || change.direction === "flat" || stat === "total"
      ? "text-faint"
      : change.direction === "up"
        ? "text-danger"
        : "text-success";
  return (
    <div className="bg-surface px-4 py-3">
      <div className="flex items-center gap-1 text-xs font-medium text-faint hyphens-auto wrap-anywhere">
        {stat === "error" && <Icon name="error" className="text-danger" />}
        {stat === "warn" && <Icon name="warning" className="text-warning" />}
        {t(`logs.overview.stat.${stat}`)}
      </div>
      <div className="mt-2 font-mono text-lg font-semibold leading-none text-text">{totals[stat].toLocaleString()}</div>
      {change && (
        <div className={`mt-2 flex items-center gap-1 text-xs ${tone}`}>
          {change.direction !== "flat" && <Icon name={change.direction === "up" ? "arrow-up" : "arrow-down"} />}
          {change.direction === "flat"
            ? t("logs.overview.change.flat")
            : change.pct === null
              ? t("logs.overview.change.new")
              : t(`logs.overview.change.${change.direction}`, { pct: change.pct })}
        </div>
      )}
    </div>
  );
}

function OverviewSkeleton() {
  const block = "animate-pulse rounded-md bg-surface-raised motion-reduce:animate-none";
  return (
    <div className="flex flex-col gap-3" aria-hidden="true">
      <div className="grid grid-cols-3 gap-px overflow-hidden rounded-md border border-border bg-border">
        {Array.from({ length: 3 }, (_, i) => (
          <div key={i} className="h-16 bg-surface" />
        ))}
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <div className={`h-48 ${block}`} />
        <div className={`h-48 ${block}`} />
      </div>
    </div>
  );
}

function OverviewBody({
  summary,
  filter,
  onPick,
}: {
  summary: LogSummary;
  filter: LogListFilter;
  onPick: (pick: ChartPick) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-3 gap-px overflow-hidden rounded-md border border-border bg-border">
        {(["error", "warn", "total"] as const).map((stat) => (
          <Stat key={stat} stat={stat} totals={summary.totals} previous={summary.previous} />
        ))}
      </div>
      <div className="grid items-start gap-3 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-3">
          <LogVolumeChart
            summary={summary}
            selected={filter.slice}
            onPick={(bucket) => onPick({ kind: "bucket", bucket })}
          />
          <LogCategoryBars
            categories={summary.categories}
            selected={filter.category}
            onPick={(category) => onPick({ kind: "category", category })}
          />
        </div>
        <LogProblems
          problems={summary.problems}
          selectedPattern={filter.problem?.pattern ?? null}
          onPick={(problem) => onPick({ kind: "problem", problem })}
        />
      </div>
    </div>
  );
}

/** Settings → Logs charts: when problems spike, which part of the app is noisy, and what keeps failing. */
export function LogOverview({ filter, onPick }: { filter: LogListFilter; onPick: (pick: ChartPick) => void }) {
  const { t } = useTranslation();
  const [range, setRange] = useState<LogSummaryRange>(DEFAULT_RANGE);
  const query = useLogSummaryQuery(range);
  const summary = query.data;

  const content = (() => {
    if (summary) {
      if (summary.totals.total === 0) {
        return <EmptyHint icon="activity" text={t("logs.overview.empty")} subtext={t("logs.overview.emptyHint")} />;
      }
      return (
        <div className={`transition-opacity duration-fast ${query.isPlaceholderData ? "opacity-60" : ""}`}>
          <OverviewBody summary={summary} filter={filter} onPick={onPick} />
        </div>
      );
    }
    if (query.isError) {
      return (
        <InlineError
          message={t("logs.overview.loadFailed", { message: getErrorMessage(query.error) })}
          onRetry={() => void query.refetch()}
        />
      );
    }
    return <OverviewSkeleton />;
  })();

  return (
    <div className="flex flex-col gap-3">
      <RangePicker range={range} onChange={setRange} />
      {content}
    </div>
  );
}
