import {
  memo,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useTranslation } from "../../i18n";
import { useVirtualizer } from "@tanstack/react-virtual";
import { formatDur } from "../../lib";
import { useJobActions, type JobActions } from "../../hooks/useJobActions";
import type { Job } from "../../types";
import type { QueuePlace } from "../../../shared/queue-order";
import { MiniBtn, ProgressSmall, RowActionsMenu } from "../../ui/primitives";
import { JobStatusBadge } from "../jobs/JobStatusBadge";
import { AnalyzingLabel } from "./AnalyzingLabel";
import { jobDerived } from "./job-derived";
import { Icon } from "../../ui/Icon";

interface JobsTableDesktopProps {
  jobs: Job[];
  currentJobId: number | null;
  selectedIds: Set<number>;
  setSelectedIds: Dispatch<SetStateAction<Set<number>>>;
  onPreview: (jobId: number) => void;
  onOpenLogs: (jobId: number) => void;
  onOpenDetails: (job: Job) => void;
  /** Opens the panel of the file a job translates; without it the name is plain text. */
  onOpenFile?: (job: Job) => void;
  /** Opens that panel with its "Translate to…" form, to add another language. */
  onTranslateFile?: (job: Job) => void;
  /** Rows rendered before the jobs on the same grid: Library files with no job yet. */
  leadingRows?: ReactNode;
  /** Whether `leadingRows` holds anything, so the empty-table message knows. */
  hasLeadingRows?: boolean;
  /** Each queued job's place in line (queueOrder); other jobs have none. */
  queue?: ReadonlyMap<number, QueuePlace>;
  /** What an empty table says instead of "No jobs match these filters". */
  emptyText?: string;
}

const TH = "px-3 py-2 text-left text-xs font-semibold uppercase tracking-[0.4px] text-faint border-b border-border";
export const TD = "px-3 py-2 align-middle border-b border-border-subtle";

// Shared column template so the header row and the virtualized body rows stay
// pixel-aligned. Column order: select | file | target | status | progress |
// time | actions. Every track must be either fixed or fr — the header and each
// row are separate grid containers, so a `max-content` track resolves per row
// and the columns drift out of alignment. File is the one flexible track; the
// table is a size container, and Target, Progress, then Time join only once the
// File column keeps room for a readable name beside them. Below the narrowest
// layout (a 768px window, or a widened folder sidebar) File keeps 12rem and the
// table scrolls sideways rather than squeezing the name away.
export const GRID_ROW =
  "grid grid-cols-[32px_minmax(12rem,1fr)_160px_224px] @3xl:grid-cols-[32px_minmax(12rem,1fr)_120px_160px_224px] @4xl:grid-cols-[32px_minmax(12rem,1fr)_120px_160px_140px_224px] @6xl:grid-cols-[32px_minmax(12rem,1fr)_120px_160px_140px_80px_224px]";
/** Visibility of the Target, Progress and Time cells, in step with GRID_ROW's tracks. */
export const TARGET_CELL = "hidden @3xl:block";
export const PROGRESS_CELL = "hidden @4xl:flex";
export const TIME_CELL = "hidden @6xl:block";
// Estimated row height in px: a two-line row with its 44px action buttons.
// react-virtual measures actual heights, so this is only an initial estimate.
const ROW_ESTIMATE = 61;
// Above this many rows we window the list; below it we render everything so
// small queues keep simple, fully-rendered behavior.
const VIRTUALIZE_THRESHOLD = 200;
/** The page's scroller, the app's <main>: a long list scrolls with the page instead of in a box of its own. */
function pageScroller(element: HTMLElement): HTMLElement {
  return element.closest("main") ?? (document.scrollingElement as HTMLElement);
}

export function JobsTableDesktop({
  jobs,
  currentJobId,
  selectedIds,
  setSelectedIds,
  onPreview,
  onOpenLogs,
  onOpenDetails,
  onOpenFile,
  onTranslateFile,
  leadingRows,
  hasLeadingRows = false,
  queue,
  emptyText,
}: JobsTableDesktopProps) {
  const { t } = useTranslation();
  const jobActions = useJobActions({
    onDeleted: useCallback(
      (id: number) => {
        setSelectedIds((s) => {
          if (!s.has(id)) return s;
          const n = new Set(s);
          n.delete(id);
          return n;
        });
      },
      [setSelectedIds],
    ),
  });

  const pendingIds = jobs.filter((j) => j.status === "pending").map((j) => j.id);
  const visiblePendingSelectedCount = pendingIds.filter((id) => selectedIds.has(id)).length;
  const allPendingSelected = pendingIds.length > 0 && visiblePendingSelectedCount === pendingIds.length;
  const somePendingSelected = visiblePendingSelectedCount > 0 && !allPendingSelected;

  const toggleOne = useCallback(
    (id: number) => {
      setSelectedIds((s) => {
        const n = new Set(s);
        if (n.has(id)) n.delete(id);
        else n.add(id);
        return n;
      });
    },
    [setSelectedIds],
  );

  const toggleAllVisible = () => {
    setSelectedIds((s) => {
      const n = new Set(s);
      if (allPendingSelected) {
        for (const id of pendingIds) n.delete(id);
      } else {
        for (const id of pendingIds) n.add(id);
      }
      return n;
    });
  };

  const shouldVirtualize = jobs.length > VIRTUALIZE_THRESHOLD;

  return (
    <div className="@container overflow-x-auto">
      <div className="text-sm" role="table">
        {/* Header row — shares the grid template with body rows for column alignment. */}
        <div role="row" className={GRID_ROW}>
          <div className={TH} role="columnheader">
            <input
              type="checkbox"
              className="accent-accent"
              disabled={pendingIds.length === 0}
              checked={allPendingSelected}
              ref={(el) => {
                if (el) el.indeterminate = somePendingSelected;
              }}
              onChange={toggleAllVisible}
              aria-label={t("dashboard.col.selectAll")}
            />
          </div>
          <div className={TH} role="columnheader">
            {t("dashboard.col.file")}
          </div>
          <div className={`${TH} ${TARGET_CELL}`} role="columnheader">
            {t("dashboard.col.target")}
          </div>
          <div className={TH} role="columnheader">
            {t("dashboard.col.status")}
          </div>
          <div className={`${TH} ${PROGRESS_CELL}`} role="columnheader">
            {t("dashboard.col.progress")}
          </div>
          <div className={`${TH} ${TIME_CELL}`} role="columnheader">
            {t("dashboard.col.time")}
          </div>
          <div className={TH} role="columnheader">
            {t("dashboard.col.actions")}
          </div>
        </div>

        {leadingRows}
        {jobs.length === 0 && !hasLeadingRows && (
          <div role="row">
            <div role="cell" className="px-4 py-8 text-center text-xs text-faint">
              {emptyText ?? t("dashboard.noJobsMatchFilter")}
            </div>
          </div>
        )}

        {jobs.length > 0 && shouldVirtualize ? (
          <VirtualJobRows
            jobs={jobs}
            currentJobId={currentJobId}
            selectedIds={selectedIds}
            onToggle={toggleOne}
            onPreview={onPreview}
            onOpenLogs={onOpenLogs}
            onOpenDetails={onOpenDetails}
            onOpenFile={onOpenFile}
            onTranslateFile={onTranslateFile}
            jobActions={jobActions}
            queue={queue}
          />
        ) : (
          jobs.map((job) => (
            <JobsTableRow
              key={job.id}
              job={job}
              place={queue?.get(job.id)}
              isActive={job.id === currentJobId}
              isSelected={selectedIds.has(job.id)}
              onToggle={toggleOne}
              onPreview={onPreview}
              onOpenLogs={onOpenLogs}
              onOpenDetails={onOpenDetails}
              onOpenFile={onOpenFile}
              onTranslateFile={onTranslateFile}
              jobActions={jobActions}
            />
          ))
        )}
      </div>
    </div>
  );
}

const SKELETON_ROWS = 5;

/** Placeholder rows on the real column grid while the first jobs request is in flight. */
export function JobsTableSkeleton() {
  const { t } = useTranslation();
  return (
    <div className="@container overflow-x-auto" role="status" aria-busy="true" aria-label={t("errors.loading")}>
      <span className="sr-only">{t("errors.loading")}</span>
      <div className="text-sm" aria-hidden="true">
        {Array.from({ length: SKELETON_ROWS }, (_, i) => (
          <div key={i} className={`${GRID_ROW} items-center`}>
            <div className={TD} />
            <div className={TD}>
              <div className="h-4 w-3/4 rounded-sm bg-surface-highlight" />
            </div>
            <div className={`${TD} ${TARGET_CELL}`}>
              <div className="h-3 w-24 rounded-sm bg-surface-raised" />
            </div>
            <div className={TD}>
              <div className="h-6 w-20 rounded-full bg-surface-raised" />
            </div>
            <div className={`${TD} ${PROGRESS_CELL}`}>
              <div className="h-3 w-16 rounded-sm bg-surface-raised" />
            </div>
            <div className={`${TD} ${TIME_CELL}`}>
              <div className="h-3 w-10 rounded-sm bg-surface-raised" />
            </div>
            <div className={TD}>
              <div className="h-7 w-24 rounded-sm bg-surface-raised" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

interface JobsTableRowProps {
  job: Job;
  place?: QueuePlace;
  isActive: boolean;
  isSelected: boolean;
  onToggle: (id: number) => void;
  onPreview: (jobId: number) => void;
  onOpenLogs: (jobId: number) => void;
  onOpenDetails: (job: Job) => void;
  onOpenFile?: (job: Job) => void;
  onTranslateFile?: (job: Job) => void;
  jobActions: JobActions;
}

/**
 * One grid row. Memoized so a progress tick re-renders only the translating
 * row: the optimistic jobs patch replaces just that job's object, and every
 * other prop (selection, handlers, actions) holds a stable identity.
 */
const JobsTableRow = memo(function JobsTableRow({
  job,
  place,
  isActive,
  isSelected,
  onToggle,
  onPreview,
  onOpenLogs,
  onOpenDetails,
  onOpenFile,
  onTranslateFile,
  jobActions,
}: JobsTableRowProps) {
  const { t } = useTranslation();
  const { srtName, pct, isPending, isSkipped, reason, connectionText, connectionTitle } = jobDerived(job);
  const highlight = isActive || isSelected ? "bg-accent-soft" : "hover:bg-surface-raised";
  return (
    <div role="row" className={`${GRID_ROW} items-stretch ${highlight}`}>
      <div className={`${TD} flex items-center`} role="cell">
        {isPending && (
          <input
            type="checkbox"
            className="accent-accent"
            checked={isSelected}
            onChange={() => onToggle(job.id)}
            aria-label={t("dashboard.col.select")}
          />
        )}
      </div>
      <div className={`${TD} min-w-0`} role="cell">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="subtitle" className="text-faint" />
          <div className="min-w-0">
            {onOpenFile ? (
              <button
                type="button"
                onClick={() => onOpenFile(job)}
                title={job.srt_path}
                className="block max-w-full truncate text-left text-sm font-medium text-text hover:underline"
              >
                {srtName}
              </button>
            ) : (
              <div className="truncate text-sm font-medium text-text" title={job.srt_path}>
                {srtName}
              </div>
            )}
          </div>
        </div>
      </div>
      {/* Fixed-width columns wrap instead of nowrap-overflowing: long target
            names ("Traditional Chinese (Taiwan)") take a second line. One muted
            line — the queue mostly shares a single target, so this column is
            context, not content. */}
      <div className={`${TD} ${TARGET_CELL} text-xs text-faint`} role="cell">
        {job.target_lang} · {job.lang_code}
      </div>
      <div className={TD} role="cell">
        <div className="flex flex-wrap items-center gap-2">
          <JobStatusBadge job={job} place={place} />
          {reason && (
            <span className="rounded-full bg-danger-soft px-2 py-1 text-xs text-danger">
              {t(`dashboard.errorReason.${reason}`)}
            </span>
          )}
        </div>
      </div>
      <div className={`${TD} ${PROGRESS_CELL} flex-col items-start justify-center gap-1`} role="cell">
        {job.status === "translating" ? (
          <>
            {job.analyzing_since && job.completed_cues === 0 ? (
              <AnalyzingLabel since={job.analyzing_since} />
            ) : (
              <ProgressSmall pct={pct} />
            )}
            {/* Parallel mode runs jobs on different connections; name the machine. */}
            {job.connection && (
              <span
                className="max-w-[140px] truncate text-xs leading-4 text-faint"
                title={connectionTitle ?? undefined}
              >
                {connectionText}
              </span>
            )}
          </>
        ) : job.status === "done" ? (
          <span className="text-xs text-faint">
            {t("dashboard.cues", { completed: job.completed_cues, total: job.total_cues })}
          </span>
        ) : null}
      </div>
      <div className={`${TD} ${TIME_CELL} font-mono text-xs text-muted whitespace-nowrap`} role="cell">
        {job.duration_seconds ? formatDur(job.duration_seconds) : ""}
      </div>
      <div className={TD} role="cell">
        {/* One primary action per status; everything else lives behind the ⋯
              menu. 46 rows of Preview/Re-translate/Details/× was visual noise,
              and the delete glyph wrapped onto its own orphan line. */}
        <div className="flex flex-wrap items-center gap-2">
          {(job.status === "done" || job.status === "translating") && (
            <MiniBtn onClick={() => onPreview(job.id)}>{t("dashboard.action.preview")}</MiniBtn>
          )}
          {/* A translating job can be cancelled on its own: the LLM work is
                aborted and the job ends as a cancelled error, while the queue
                keeps running with the next pending job. */}
          {job.status === "translating" && (
            <MiniBtn tone="warning" onClick={() => jobActions.cancel(job.id)}>
              {t("dashboard.action.cancel")}
            </MiniBtn>
          )}
          {job.status === "error" && (
            <MiniBtn tone="warning" onClick={() => jobActions.retry(job.id)}>
              {t("dashboard.action.retry")}
            </MiniBtn>
          )}
          {/* A skipped job was never translated, so "Re-translate" is the wrong
                promise — it gets its own wording and a highlighted treatment. */}
          {isSkipped && (
            <MiniBtn tone="warning" onClick={() => jobActions.retranslate(job.id)}>
              {t("dashboard.action.translateAnyway")}
            </MiniBtn>
          )}
          {isPending && job.priority > 0 && (
            <MiniBtn onClick={() => jobActions.moveBack(job.id)}>{t("dashboard.action.moveBack")}</MiniBtn>
          )}
          {isPending && job.priority <= 0 && (
            <MiniBtn onClick={() => jobActions.runNext(job.id)}>{t("dashboard.action.runNext")}</MiniBtn>
          )}
          <RowActionsMenu
            items={[
              ...(job.status === "done"
                ? [{ label: t("dashboard.action.retranslate"), onClick: () => jobActions.retranslate(job.id) }]
                : []),
              ...(job.status === "error"
                ? [{ label: t("dashboard.action.logs"), onClick: () => onOpenLogs(job.id) }]
                : []),
              ...(onTranslateFile
                ? [{ label: t("library.panel.translateTo"), onClick: () => onTranslateFile(job) }]
                : []),
              { label: t("dashboard.action.details"), onClick: () => onOpenDetails(job) },
              {
                label: t("dashboard.action.delete"),
                onClick: () => {
                  void jobActions.remove(job.id);
                },
                danger: true,
                disabled: jobActions.isDeleting,
              },
            ]}
          />
        </div>
      </div>
    </div>
  );
});

interface VirtualJobRowsProps {
  jobs: Job[];
  currentJobId: number | null;
  selectedIds: Set<number>;
  onToggle: (id: number) => void;
  onPreview: (jobId: number) => void;
  onOpenLogs: (jobId: number) => void;
  onOpenDetails: (job: Job) => void;
  onOpenFile?: (job: Job) => void;
  onTranslateFile?: (job: Job) => void;
  jobActions: JobActions;
  queue?: ReadonlyMap<number, QueuePlace>;
}

// Windowed body renderer: only the rows currently in (or near) the viewport are
// mounted. Rows are absolutely positioned inside a spacer whose height equals
// the virtualizer's total size, producing the standard top/bottom spacer effect.
function VirtualJobRows({
  jobs,
  currentJobId,
  selectedIds,
  onToggle,
  onPreview,
  onOpenLogs,
  onOpenDetails,
  onOpenFile,
  onTranslateFile,
  jobActions,
  queue,
}: VirtualJobRowsProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  // How far down the page the list starts: what sits above it (filters, chips) can change height.
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const page = pageScroller(list);
    setScroller(page);
    const measure = () =>
      setScrollMargin(list.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(page);
    for (const child of Array.from(page.children)) observer.observe(child);
    return () => observer.disconnect();
  }, []);
  const virtualizer = useVirtualizer({
    count: jobs.length,
    getScrollElement: () => scroller,
    estimateSize: () => ROW_ESTIMATE,
    overscan: 12,
    scrollMargin,
  });

  return (
    <div ref={listRef}>
      <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
        {virtualizer.getVirtualItems().map((vitem) => {
          const job = jobs[vitem.index];
          return (
            <div
              key={job.id}
              data-index={vitem.index}
              ref={virtualizer.measureElement}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${vitem.start - scrollMargin}px)`,
              }}
            >
              <JobsTableRow
                job={job}
                place={queue?.get(job.id)}
                isActive={job.id === currentJobId}
                isSelected={selectedIds.has(job.id)}
                onToggle={onToggle}
                onPreview={onPreview}
                onOpenLogs={onOpenLogs}
                onOpenDetails={onOpenDetails}
                onOpenFile={onOpenFile}
                onTranslateFile={onTranslateFile}
                jobActions={jobActions}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
