import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { NavLink, useSearchParams } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { useVirtualizer } from "@tanstack/react-virtual";
import * as api from "../../api";
import { transcriptionProvider } from "../../../shared/transcription";
import { useLoadState, useLogsQuery, useSettingsQuery, useTranscriptionLogsQuery, useIsMobile } from "../../hooks";
import { fullTime, getErrorMessage, highlightText, relativeTime } from "../../lib";
import type { LogEntry, LogLevel } from "../../types";
import { useToast } from "../../ui/Toast";
import { useConfirm } from "../../ui/ConfirmModal";
import { Accordion, RowActionsMenu, Tabs, PageHeader, Select } from "../../ui/primitives";
import { LoadRegion } from "../../ui/QueryState";
import { ActiveLogFilters } from "./ActiveLogFilters";
import { BackendLogView } from "./BackendLogView";
import { applyPick, type ChartPick, EMPTY_LOG_FILTER, type LogListFilter } from "./log-charts";
import { LogOverview } from "./LogOverview";
import { logClockTime } from "./log-time";

type LogSource = "app" | "backend";

const OVERVIEW_OPEN_KEY = "subsmelt.logs.overviewOpen";

function readOverviewOpen(): boolean {
  try {
    return localStorage.getItem(OVERVIEW_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function saveOverviewOpen(open: boolean): void {
  try {
    localStorage.setItem(OVERVIEW_OPEN_KEY, open ? "1" : "0");
  } catch {
    /* localStorage unavailable: the Overview opens closed next time */
  }
}

export function LogsPage() {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const [params, setParams] = useSearchParams();
  const initialJobParam = params.get("job");
  const parsedInitialJobId = initialJobParam ? Number(initialJobParam) : NaN;
  const [jobIdFilter, setJobIdFilter] = useState<number | null>(
    Number.isInteger(parsedInitialJobId) && parsedInitialJobId > 0 ? parsedInitialJobId : null,
  );
  const [filter, setFilter] = useState<LogListFilter>(EMPTY_LOG_FILTER);
  const { level, category } = filter;
  const [search, setSearch] = useState("");
  const [follow, setFollow] = useState(true);
  // The Whisper backend keeps its own log on its own host — a separate source,
  // not another category of app log, so it gets a source switch rather than
  // being merged into the app's store.
  const [selectedSource, setSource] = useState<LogSource>("app");
  const hasBackendLogs = transcriptionProvider(useSettingsQuery().data?.transcription_provider) === "whisper";
  const source = hasBackendLogs ? selectedSource : "app";
  const logsQuery = useLogsQuery({
    level,
    category,
    jobId: jobIdFilter,
    from: filter.slice?.from,
    to: filter.slice?.to,
    pattern: filter.problem?.pattern,
  });
  const logsLoad = useLoadState(logsQuery);
  const logs = logsQuery.data || [];
  const backendLogsQuery = useTranscriptionLogsQuery(source === "backend", follow);
  // Filter (by search) then reverse to chronological order. Memoized so typing
  // in an unrelated field or an SSE-driven re-render doesn't re-filter/re-copy
  // the (up to 300) log entries on every render — only `logs`/`search` matter.
  const chronologicalLogs = useMemo(
    () =>
      [
        ...(search
          ? logs.filter(
              (entry) =>
                entry.message.toLowerCase().includes(search.toLowerCase()) ||
                entry.meta?.toLowerCase().includes(search.toLowerCase()),
            )
          : logs),
      ].reverse(),
    [logs, search],
  );

  useEffect(() => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (typeof jobIdFilter === "number" && Number.isInteger(jobIdFilter) && jobIdFilter > 0) {
          next.set("job", String(jobIdFilter));
        } else {
          next.delete("job");
        }
        return next;
      },
      { replace: true },
    );
  }, [jobIdFilter, setParams]);

  const handleClear = async () => {
    const ok = await confirm({
      title: t("logs.confirm.clearTitle"),
      message: t("logs.confirm.clearMessage"),
      confirmLabel: t("logs.confirm.clearConfirm"),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.clearLogsApi();
      addToast(t("logs.toast.cleared"), "info");
    } catch (e: unknown) {
      addToast(t("logs.toast.clearFailed", { message: getErrorMessage(e) }), "error");
    }
    logsQuery.refetch();
  };

  // L1 level quick-pill toggle
  const toggleLevel = (l: LogLevel) => {
    setFilter((prev) => ({ ...prev, level: prev.level === l ? "" : l }));
  };
  const pickFromChart = (pick: ChartPick) => setFilter((prev) => applyPick(prev, pick));

  const hasFilters = Boolean(level || category || jobIdFilter);
  const showingPrevious = logsLoad.kind === "ready" && logsLoad.placeholder;
  const entryCount =
    logsLoad.kind === "failed"
      ? null
      : logsLoad.kind === "loading" || showingPrevious
        ? t("errors.loading")
        : search
          ? t("logs.entriesFiltered", { filtered: chronologicalLogs.length, total: logs.length })
          : t("logs.entries", { count: chronologicalLogs.length });

  return (
    <div className="flex h-full flex-col">
      {/* Title, source tabs, follow and the overflow menu on the first row;
          search, level pills and the filters accordion below. */}
      <PageHeader
        title={t("logs.title")}
        middle={
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            {hasBackendLogs && (
              <Tabs
                tabs={[
                  { key: "app", label: t("logs.source.app") },
                  { key: "backend", label: t("logs.source.backend") },
                ]}
                activeKey={source}
                onSelect={(key) => setSource(key as LogSource)}
              />
            )}
            {source === "app" && jobIdFilter && (
              <span className="text-xs text-accent">{t("logs.filteredByJob", { id: jobIdFilter })}</span>
            )}
          </div>
        }
        actions={
          <>
            <label className="flex min-h-touch cursor-pointer items-center gap-2 text-xs text-muted md:min-h-0">
              <input
                type="checkbox"
                checked={follow}
                onChange={(e) => setFollow(e.target.checked)}
                className="accent-accent"
              />
              {t("logs.follow")}
            </label>
            {/* Clear → overflow menu (L3, destructive). Clearing only ever means
                the app's own store; the backend's file is not ours to delete. */}
            {source === "app" && (
              <RowActionsMenu items={[{ label: t("logs.clear"), danger: true, onClick: handleClear }]} />
            )}
          </>
        }
      >
        {/* Row 2: search + level quick-pills. Level and category are the app
            store's own fields — the backend tail is plain text, so it carries
            only the search box (rendered by BackendLogView). */}
        {source === "app" && (
          <div className={`mt-2 flex gap-2 ${isMobile ? "flex-col" : "flex-wrap items-center"}`}>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("logs.search")}
              aria-label={t("logs.search")}
              className="min-h-touch min-w-0 flex-1 rounded-sm border border-border bg-surface-raised px-3 py-2 text-sm text-text focus:border-accent md:min-h-0"
            />
            {/* Level quick-pills */}
            <div className="flex gap-2">
              {(["error", "warn", "info"] as const).map((l) => (
                <button
                  key={l}
                  type="button"
                  onClick={() => toggleLevel(l)}
                  aria-pressed={level === l}
                  className={`min-h-touch rounded-full border px-3 py-1 text-xs font-medium transition-colors md:min-h-0 ${
                    level === l
                      ? l === "error"
                        ? "border-danger-line bg-danger-soft text-danger"
                        : l === "warn"
                          ? "border-warning-line bg-warning-soft text-warning"
                          : "border-accent-line bg-accent-soft text-accent"
                      : "border-border bg-surface-raised text-muted hover:text-text"
                  }`}
                >
                  {l === "error" ? t("logs.level.error") : l === "warn" ? t("logs.level.warn") : t("logs.level.info")}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* L3: Filters accordion — category + job-id */}
        {source === "app" && (
          <Accordion title={t("logs.filters")} defaultOpen={hasFilters} variant="inline" className="mt-2">
            <div className={`flex gap-2 pt-1 ${isMobile ? "flex-col" : "flex-wrap items-center"}`}>
              <Select
                value={category}
                onChange={(value) => setFilter((prev) => ({ ...prev, category: value }))}
                ariaLabel={t("logs.category.all")}
              >
                <option value="">{t("logs.category.all")}</option>
                <option value="scan">{t("logs.category.scan")}</option>
                <option value="translate">{t("logs.category.translate")}</option>
                <option value="queue">{t("logs.category.queue")}</option>
                <option value="system">{t("logs.category.system")}</option>
                <option value="youtube">{t("logs.category.youtube")}</option>
              </Select>
              <input
                type="number"
                value={jobIdFilter ?? ""}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  if (!raw) {
                    setJobIdFilter(null);
                    return;
                  }
                  const next = Number(raw);
                  setJobIdFilter(Number.isInteger(next) && next > 0 ? next : null);
                }}
                placeholder={t("logs.jobId")}
                aria-label={t("logs.jobId")}
                className="min-h-touch w-28 rounded-sm border border-border bg-surface-raised px-3 py-2 text-sm text-text focus:border-accent md:min-h-0"
              />
              {typeof jobIdFilter === "number" && jobIdFilter > 0 && (
                <button
                  type="button"
                  onClick={() => setJobIdFilter(null)}
                  className="min-h-touch rounded-sm border border-border bg-surface-raised px-3 py-2 text-xs text-muted md:min-h-0"
                >
                  {t("logs.clearJobFilter")}
                </button>
              )}
            </div>
          </Accordion>
        )}

        {/* Entry count. Always one line tall, so the list does not move when the count arrives. */}
        {source === "app" && <div className="pb-1 text-xs text-faint">{entryCount ?? "\u00a0"}</div>}
      </PageHeader>

      {source === "backend" && <BackendLogView query={backendLogsQuery} follow={follow} />}

      {/* Below the header the page scrolls as one: the overview at its full height pushes the list down. */}
      {source === "app" && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="border-b border-border px-4">
            <Accordion
              title={t("logs.overview.title")}
              variant="inline"
              defaultOpen={readOverviewOpen()}
              onOpenChange={saveOverviewOpen}
            >
              <div className="pb-3">
                <LogOverview filter={filter} onPick={pickFromChart} />
              </div>
            </Accordion>
          </div>
          {(filter.slice || filter.category || filter.problem) && (
            <div className="px-4 pt-2">
              <ActiveLogFilters filter={filter} onChange={setFilter} />
            </div>
          )}
          <LoadRegion
            state={logsLoad}
            label={t("logs.title")}
            skeleton={<LogListSkeleton />}
            loadFailed={(message) => t("logs.loadFailed", { message })}
            refreshFailed={(message) => t("logs.refreshFailed", { message })}
            onRetry={() => logsQuery.refetch()}
            errorClassName="px-4 pt-2"
          >
            {chronologicalLogs.length > 0 ? (
              <div
                data-testid="primary-content"
                className={`transition-opacity duration-fast motion-reduce:transition-none ${showingPrevious ? "opacity-60" : ""}`}
              >
                <LogList logs={chronologicalLogs} search={search} follow={follow} />
              </div>
            ) : showingPrevious ? (
              // The empty message names the current filter, which the earlier list does not answer.
              <LogListSkeleton />
            ) : (
              <div className={LIST_VIEWPORT}>
                <div className="px-4 py-12 text-center text-sm text-faint">
                  {search
                    ? t("logs.noLogsSearch")
                    : jobIdFilter
                      ? t("logs.noLogsForJob")
                      : level || category || filter.slice || filter.problem
                        ? t("logs.noLogsFiltered")
                        : t("logs.noLogs")}
                </div>
              </div>
            )}
          </LoadRegion>
        </div>
      )}
    </div>
  );
}

// Above this many entries we window the list (only rows near the viewport are
// mounted). Below it we render everything so small log views stay simple and
// fully rendered, which also avoids virtualization edge cases at low counts.
const VIRTUALIZE_THRESHOLD = 200;
// The list keeps its own scroll box, so follow can pin the newest entry while the page scrolls past the overview.
const LIST_VIEWPORT = "h-[calc(100dvh-10rem)] min-h-80 overflow-y-auto px-4 py-2";
// Initial per-row height guess. Log rows are variable height because long
// messages wrap onto multiple lines, so this is only a starting estimate —
// `virtualizer.measureElement` remeasures each mounted row's true height.
const ROW_ESTIMATE = 28;

const SKELETON_MESSAGE_WIDTHS = ["w-3/4", "w-1/2", "w-2/3", "w-5/6", "w-1/3", "w-3/5", "w-1/2", "w-2/3"];

function LogListSkeleton() {
  const block = "h-4 animate-pulse rounded-sm bg-surface-highlight motion-reduce:animate-none";
  return (
    <div className={LIST_VIEWPORT} aria-hidden="true">
      {SKELETON_MESSAGE_WIDTHS.map((width, i) => (
        <div key={i} className="flex gap-3 border-b border-border-subtle py-2">
          <div className={`w-16 shrink-0 ${block}`} />
          <div className={`w-10 shrink-0 ${block}`} />
          <div className={`${width} ${block}`} />
        </div>
      ))}
    </div>
  );
}

// Picks the plain or windowed renderer by entry count. Splitting into two
// components (mirroring JobsTableDesktop's VirtualJobRows pattern) means the
// non-virtual path never instantiates `useVirtualizer` and never runs the
// virtualizer-driven scroll effect — those costs only exist above the
// threshold. Both paths share the same `LogRow` markup so behavior/styling and
// the follow-mode auto-scroll stay identical to the original single-component.
function LogList({ logs, search, follow }: { logs: LogEntry[]; search: string; follow: boolean }) {
  return logs.length > VIRTUALIZE_THRESHOLD ? (
    <VirtualLogList logs={logs} search={search} follow={follow} />
  ) : (
    <PlainLogList logs={logs} search={search} follow={follow} />
  );
}

// Non-windowed list: renders every row. Auto-scroll (follow mode) sets the
// container's scrollTop to the bottom directly. No virtualizer is created here.
function PlainLogList({ logs, search, follow }: { logs: LogEntry[]; search: string; follow: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);

  // Newest entries are at the end (chronological order). Re-run when new entries
  // arrive (length changes) or follow toggles on, matching the original.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-scrolls when entries arrive
  useEffect(() => {
    if (!follow) return;
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [logs.length, follow]);

  return (
    <div ref={scrollRef} className={LIST_VIEWPORT}>
      <div>
        {logs.map((entry) => (
          <LogRow key={entry.id} entry={entry} search={search} />
        ))}
      </div>
    </div>
  );
}

// Windowed list: only rows near the viewport are mounted. Auto-scroll (follow
// mode) drives the virtualizer to the last index.
function VirtualLogList({ logs, search, follow }: { logs: LogEntry[]; search: string; follow: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);

  const virtualizer = useVirtualizer({
    count: logs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE,
    overscan: 16,
    // Stable key per entry so dynamic measurements stay attached to the right
    // log across re-renders (filtering/new entries), independent of index.
    getItemKey: (index) => logs[index].id,
  });

  // Auto-scroll-to-latest (follow mode). Re-run when new entries arrive (length
  // changes) or follow toggles on.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-scrolls when entries arrive; the virtualizer is stable
  useEffect(() => {
    if (!follow) return;
    if (logs.length > 0) virtualizer.scrollToIndex(logs.length - 1, { align: "end" });
  }, [logs.length, follow]);

  return (
    <div
      ref={scrollRef}
      // Bounded scroll viewport for the windowed rows. `scrollbarGutter: stable`
      // reserves the scrollbar track so row width stays constant as the windowed
      // content changes height.
      className={LIST_VIEWPORT}
      style={{ scrollbarGutter: "stable" }}
    >
      <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
        {virtualizer.getVirtualItems().map((vitem) => {
          const entry = logs[vitem.index];
          return (
            <div
              key={entry.id}
              data-index={vitem.index}
              ref={virtualizer.measureElement}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${vitem.start}px)`,
              }}
            >
              <LogRow entry={entry} search={search} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

const LEVEL_META: Record<string, { label: string; color: string }> = {
  info: { label: "INFO", color: "text-accent" },
  warn: { label: "WARN", color: "text-warning" },
  error: { label: "ERR", color: "text-danger" },
};

function LogRow({ entry, search }: { entry: LogEntry; search: string }) {
  const { t, i18n } = useTranslation();
  const parts = search ? highlightText(entry.message, search) : [entry.message];
  const meta = LEVEL_META[entry.level] || { label: entry.level.toUpperCase(), color: "text-muted" };
  return (
    // Phones stack the meta line above a full-width message; from md up the
    // wrapper dissolves (contents) and the cells sit in the row. Below sm the
    // relative time goes first, so the clock time always stays.
    <div className="flex flex-col gap-1 border-b border-border-subtle py-2 font-mono text-xs md:flex-row md:gap-3">
      <div className="flex gap-3 md:contents">
        <time
          dateTime={entry.timestamp}
          title={fullTime(entry.timestamp)}
          className="min-w-20 shrink-0 cursor-default whitespace-nowrap tabular-nums text-muted"
        >
          {logClockTime(entry.timestamp, i18n.language)}
        </time>
        <span className="hidden w-20 shrink-0 whitespace-nowrap text-faint sm:inline">
          {relativeTime(entry.timestamp)}
        </span>
        <span className={`w-[40px] shrink-0 font-semibold ${meta.color}`}>{meta.label}</span>
        <span className="w-[60px] shrink-0 truncate text-faint">{entry.category}</span>
      </div>
      <div className="min-w-0 flex-1 break-words">
        <span
          className={entry.level === "error" ? "text-danger" : entry.level === "warn" ? "text-warning" : "text-muted"}
        >
          {parts.map((part, i) =>
            search && part.toLowerCase() === search.toLowerCase() ? (
              <mark key={i} className="rounded-sm bg-warning-soft px-1 text-warning">
                {part}
              </mark>
            ) : (
              <Fragment key={i}>{part}</Fragment>
            ),
          )}
        </span>
        {entry.job_id && (
          <NavLink to={`/jobs/${entry.job_id}`} className="ml-2 text-muted hover:text-accent">
            {t("logs.jobLink", { id: entry.job_id })}
          </NavLink>
        )}
      </div>
    </div>
  );
}
