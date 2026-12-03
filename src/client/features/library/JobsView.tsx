import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { getErrorMessage } from "../../lib";
import { str } from "../../lib/settings-value";
import { useIsMobile, useJobsQuery, useMutationWithInvalidation, useSettingsQuery } from "../../hooks";
import { useToast } from "../../ui/Toast";
import { useConfirm } from "../../ui/ConfirmModal";
import type { Job } from "../../types";
import { ActionButton, EmptyHint, SelectionBar } from "../../ui/primitives";
import { InlineError } from "../../ui/QueryState";
import { JobsTableDesktop, JobsTableSkeleton } from "../dashboard/JobsTableDesktop";
import { JobCardMobile, JobCardSkeleton } from "../dashboard/JobCardMobile";
import { QueueToolbar } from "../dashboard/QueueToolbar";
import { parentFolderLabel, useDashboardDerivedState } from "../dashboard/useDashboardDerivedState";
import { folderInScope } from "./folder-scope";
import type { FileSort, JobStatusFilter } from "./dashboard-params";
import type { UseManualTranscriptionResult } from "../dashboard/useManualTranscription";
import { Icon } from "../../ui/Icon";
import { useLibraryQuery } from "../../hooks";
import { FileCardMobile, FileRowDesktop } from "./FileRows";
import type { FileRow } from "./file-rows";
import { PageWindowedList } from "../../ui/PageWindowedList";
import { LibraryPanel } from "./LibraryPanel";
import { LibraryEmpty } from "./LibraryStates";
import type { LibraryItem } from "./library-model";
import { useLibraryFiles } from "./useLibraryFiles";
import { useSelectedChipInView } from "./useSelectedChipInView";
import type { RowLayout } from "./dashboard-params";
import {
  fileEntries,
  fileFilterOptions,
  fileMatchesFilters,
  fileMatchesStatus,
  sortFileEntries,
  type FileEntry,
} from "./file-entries";
import { FileList } from "./FileList";
import { selectCls } from "../../ui/SortControls";
import { inQueueOrder, queueOrder } from "../../../shared/queue-order";

/** A phone card: a Library file with no job yet, or a job. */
type MobileItem = FileRow | Job;
// First guesses at a phone card's height and the space between cards, in px; each card is measured once shown.
const MOBILE_CARD_ESTIMATE = 120;
const MOBILE_CARD_GAP = 8;

// What needs someone comes first: the work under way, then failures, then files
// nobody has started, then the finished lists people only look things up in.
const SEGMENT_ORDER: readonly JobStatusFilter[] = [
  "queue",
  "error",
  "needsTranscription",
  "notQueued",
  "manual",
  "done",
  "skipped",
  "all",
];

/** Apply only filters whose controls are available; keep selections for recovery. */
export function visibleFileEntries(
  entries: FileEntry[],
  status: JobStatusFilter,
  target: string,
  query: string,
  folder: string,
  rootLabel: string,
  sort: FileSort,
  jobsUnavailable: boolean,
): FileEntry[] {
  const effectiveStatus = jobsUnavailable ? "all" : status;
  const effectiveTarget = jobsUnavailable ? "all" : target;
  return sortFileEntries(
    entries
      .filter((entry) => fileMatchesStatus(entry, effectiveStatus, effectiveTarget))
      .filter((entry) => fileMatchesFilters(entry, query, folder, effectiveTarget, rootLabel)),
    sort,
  );
}

interface JobsViewProps {
  status: JobStatusFilter;
  onStatusChange: (status: JobStatusFilter) => void;
  /** One row per job, or one per Library file with its language chips. */
  rows: RowLayout;
  onRowsChange: (rows: RowLayout) => void;
  fileSort: FileSort;
  onFileSortChange: (sort: FileSort) => void;
  /** The folder shown with its subfolders (empty for the whole library), kept in the URL by the page. */
  folder: string;
  onFolderChange: (folder: string) => void;
  queueRunning: boolean;
  currentJobId: number | null;
  onPreview: (jobId: number) => void;
  onOpenDetails: (job: Job) => void;
  onOpenLogs: (jobId: number) => void;
  /** Library files, for the rows of work with no job yet and the per-file panel. */
  items: LibraryItem[];
  transcription: UseManualTranscriptionResult;
  transcriptionEnabled: boolean;
  onOpenJob: (jobId: number) => void;
}

/**
 * The Library's main view: every job (Convert uploads included), plus the
 * Library files with no job yet — videos waiting for a transcription and
 * languages never queued — with search, filters and the queue's bulk actions.
 * A file name opens that file's panel.
 */
export function JobsView({
  status,
  onStatusChange,
  rows,
  onRowsChange,
  fileSort,
  onFileSortChange,
  folder: folderFilter,
  onFolderChange: setFolderFilter,
  queueRunning,
  currentJobId,
  onPreview,
  onOpenDetails,
  onOpenLogs,
  items,
  transcription,
  transcriptionEnabled,
  onOpenJob,
}: JobsViewProps) {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const jobsQuery = useJobsQuery();
  const settingsQuery = useSettingsQuery();
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [targetFilter, setTargetFilter] = useState("all");
  const [query, setQuery] = useState("");
  const jobsUnavailable = jobsQuery.data === undefined || jobsQuery.isError;
  const searchRef = useRef<HTMLInputElement>(null);
  const libraryQuery = useLibraryQuery();

  const startSelectedMutation = useMutationWithInvalidation((ids: number[]) => api.startQueue(ids));
  const runNextSelectedMutation = useMutationWithInvalidation((ids: number[]) => api.runJobsNext(ids));
  const clearJobsMutation = useMutationWithInvalidation((ids: number[] | undefined) => api.clearJobs(ids));
  const deleteSelectedMutation = useMutationWithInvalidation((ids: number[]) => api.deleteJobsApi(ids));
  const retrySelectedMutation = useMutationWithInvalidation((ids: number[]) => api.retryJobsApi(ids));
  const forceSelectedMutation = useMutationWithInvalidation((ids: number[]) => api.forceJobsApi(ids));

  const allJobs: Job[] = useMemo(() => jobsQuery.data?.jobs || [], [jobsQuery.data]);
  // Places count the whole queue, not only the folder shown: #1 is the job that runs next anywhere.
  const queue = useMemo(() => {
    const paused = (jobsQuery.data?.batches ?? []).filter((batch) => batch.state === "paused");
    return queueOrder(allJobs, new Set(paused.map((batch) => batch.id)));
  }, [allJobs, jobsQuery.data?.batches]);
  const mediaDir = str(settingsQuery.data?._media_dir, "/media");
  // The folder chosen in the sidebar narrows everything below it: the rows, the
  // status counts, the filter options and what the bulk actions act on.
  const rootFolderLabel = t("dashboard.folderRoot");
  const externalFolderLabel = t("dashboard.folderExternal");
  const jobs = useMemo(
    () =>
      allJobs.filter((job) =>
        folderInScope(
          parentFolderLabel(job.srt_path, mediaDir, rootFolderLabel, externalFolderLabel),
          folderFilter,
          rootFolderLabel,
          externalFolderLabel,
        ),
      ),
    [allJobs, mediaDir, folderFilter, rootFolderLabel, externalFolderLabel],
  );
  const folderItems = useMemo(
    () => items.filter((item) => folderInScope(item.folder || rootFolderLabel, folderFilter, rootFolderLabel)),
    [items, folderFilter, rootFolderLabel],
  );
  const {
    finishedJobCount,
    selectedPendingCount,
    selectedPendingIds,
    folderOptions,
    targetOptions,
    filteredJobs,
    visiblePendingIds,
    visibleErrorIds,
    visibleRetranslatableIds,
    statusSegments,
  } = useDashboardDerivedState({
    jobs,
    mediaDir,
    statusFilter: status,
    folderFilter,
    targetFilter,
    query,
    selectedIds,
    queue,
    t,
  });
  const jobsById = useMemo(() => new Map(allJobs.map((job) => [job.id, job])), [allJobs]);
  const files = useLibraryFiles({
    items: folderItems,
    jobsById,
    status,
    query,
    folderFilter,
    targetFilter,
    rootLabel: t("dashboard.folderRoot"),
    transcription,
    transcriptionEnabled,
  });
  const rootLabel = t("dashboard.folderRoot");
  const entries = useMemo(() => fileEntries(folderItems, jobsById), [folderItems, jobsById]);
  const entryOptions = useMemo(() => fileFilterOptions(entries, rootLabel), [entries, rootLabel]);
  const allFolderOptions = useMemo(
    () =>
      Array.from(new Set([...folderOptions, ...files.folders, ...entryOptions.folders])).sort((a, b) =>
        a.localeCompare(b),
      ),
    [folderOptions, files.folders, entryOptions.folders],
  );
  const allTargetOptions = useMemo(
    () =>
      Array.from(new Set([...targetOptions, ...files.targets, ...entryOptions.targets])).sort((a, b) =>
        a.localeCompare(b),
      ),
    [targetOptions, files.targets, entryOptions.targets],
  );
  const fileSegmentCount = files.counts.needsTranscription + files.counts.notQueued + files.counts.manual;
  const fileSegments = [
    { key: "needsTranscription" as const, label: t("library.filter.needsTranscription"), color: "text-warning" },
    { key: "notQueued" as const, label: t("library.row.notQueued"), color: "text-muted" },
    { key: "manual" as const, label: t("library.row.manual"), color: "text-muted" },
  ]
    .map((segment) => ({ ...segment, count: files.counts[segment.key] }))
    .filter((segment) => segment.count > 0 || status === segment.key);
  const segments = [
    ...statusSegments.map((segment) =>
      segment.key === "all" ? { ...segment, count: segment.count + fileSegmentCount } : segment,
    ),
    ...fileSegments,
  ].sort((a, b) => SEGMENT_ORDER.indexOf(a.key) - SEGMENT_ORDER.indexOf(b.key));
  const visibleEntries = useMemo(
    () => visibleFileEntries(entries, status, targetFilter, query, folderFilter, rootLabel, fileSort, jobsUnavailable),
    [entries, status, targetFilter, query, folderFilter, rootLabel, fileSort, jobsUnavailable],
  );
  // In Files rows the filters count files, not jobs.
  const shownSegments =
    rows === "files"
      ? segments.map((segment) => ({
          ...segment,
          count: entries.filter((entry) => fileMatchesStatus(entry, segment.key, targetFilter)).length,
        }))
      : segments;

  const chipRowRef = useSelectedChipInView(status, shownSegments.map((segment) => segment.key).join(" "));

  // A job with no Library file (a Convert upload) has no file panel; its details stand in.
  const openFile = useCallback(
    (job: Job) => {
      if (!files.openJobFile(job)) onOpenDetails(job);
    },
    [files, onOpenDetails],
  );
  const translateFile = useCallback(
    (job: Job) => {
      if (!files.openJobFile(job, true)) onOpenDetails(job);
    },
    [files, onOpenDetails],
  );

  // "/" focuses the search box, as it did on the old Files view.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (target.closest("input, textarea, select, [contenteditable]") || document.querySelector('[aria-modal="true"]'))
        return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const pendingIdSet = new Set(jobs.filter((j) => j.status === "pending").map((j) => j.id));
    setSelectedIds((prev) => {
      const next = new Set(Array.from(prev).filter((id) => pendingIdSet.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [jobs]);

  const reportFailure = (e: unknown) =>
    addToast(e instanceof Error ? e.message : t("dashboard.toast.actionFailed"), "error");

  const handleRunSelected = async () => {
    if (selectedPendingIds.length === 0) return;
    try {
      await startSelectedMutation.mutateAsync(selectedPendingIds);
      addToast(t("dashboard.toast.runSelectedStarted", { count: selectedPendingIds.length }), "info");
      setSelectedIds(new Set());
    } catch (e) {
      reportFailure(e);
    }
  };

  const handleRunNextSelected = async () => {
    if (selectedPendingIds.length === 0) return;
    try {
      const { moved, ignored } = await runNextSelectedMutation.mutateAsync(
        inQueueOrder(queue, new Set(selectedPendingIds)),
      );
      const ignoredNote = ignored > 0 ? ` ${t("dashboard.toast.movedNextIgnored", { count: ignored })}` : "";
      addToast(`${t("dashboard.toast.movedNext", { count: moved })}${ignoredNote}`, "info");
      setSelectedIds(new Set());
    } catch (e) {
      reportFailure(e);
    }
  };

  const handleClearFinished = async () => {
    const ok = await confirm({
      title: t("dashboard.confirm.clearTitle"),
      message: t("dashboard.confirm.clearMessage", { count: finishedJobCount }),
      confirmLabel: t("dashboard.confirm.clearConfirm"),
      danger: true,
    });
    if (!ok) return;
    try {
      // With a folder chosen, the count above was that folder's: clear exactly those jobs.
      await clearJobsMutation.mutateAsync(
        folderFilter === ""
          ? undefined
          : jobs.filter((j) => j.status === "done" || j.status === "error" || j.status === "skipped").map((j) => j.id),
      );
      setSelectedIds(new Set());
      addToast(t("dashboard.toast.jobsCleared"), "info");
    } catch (e) {
      reportFailure(e);
    }
  };

  const handleDeleteSelected = async () => {
    if (selectedPendingIds.length === 0) return;
    const ok = await confirm({
      title: t("dashboard.confirm.deleteSelectedTitle"),
      message: t("dashboard.confirm.deleteSelectedMessage", { count: selectedPendingIds.length }),
      confirmLabel: t("dashboard.confirm.deleteSelectedConfirm"),
      danger: true,
    });
    if (!ok) return;
    try {
      const result = await deleteSelectedMutation.mutateAsync(selectedPendingIds);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of selectedPendingIds) next.delete(id);
        return next;
      });
      addToast(t("dashboard.toast.selectedDeleted", { count: result.deleted }), "info");
    } catch (e) {
      reportFailure(e);
    }
  };

  const handleRetryVisibleErrors = async () => {
    if (visibleErrorIds.length === 0) return;
    try {
      const result = await retrySelectedMutation.mutateAsync(visibleErrorIds);
      addToast(t("dashboard.toast.retrySelectedStarted", { count: result.updated }), "info");
    } catch (e) {
      reportFailure(e);
    }
  };

  const handleRetranslateVisible = async () => {
    if (visibleRetranslatableIds.length === 0) return;
    const ok = await confirm({
      title: t("dashboard.confirm.retranslateVisibleTitle"),
      message: t("dashboard.confirm.retranslateVisibleMessage", { count: visibleRetranslatableIds.length }),
      confirmLabel: t("dashboard.confirm.retranslateVisibleConfirm"),
      danger: true,
    });
    if (!ok) return;
    try {
      const result = await forceSelectedMutation.mutateAsync(visibleRetranslatableIds);
      addToast(t("dashboard.toast.forceSelectedStarted", { count: result.updated }), "info");
    } catch (e) {
      reportFailure(e);
    }
  };

  const toggleSelectedJob = useCallback((id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // An empty list says what its status holds, unless a search or a language filter narrowed it.
  const narrowed = targetFilter !== "all" || query.trim() !== "";
  const emptyText = narrowed ? t("dashboard.noJobsMatchFilter") : t(`dashboard.empty.${status}`);

  const list = (() => {
    // Until the first /api/jobs response the list is unknown, not empty:
    // a skeleton or the failure, never the "no jobs" hint.
    if (rows === "files" && jobsUnavailable) {
      if (libraryQuery.data === undefined)
        return (
          <div role="status" className="p-4">
            {t("errors.loading")}
          </div>
        );
      return (
        <FileList
          entries={visibleEntries.map((entry) => ({ ...entry, chips: [] }))}
          rootLabel={rootLabel}
          onOpen={() => {}}
          pendingReviewsByPath={transcription.pendingReviewsByPath}
          disabled
        />
      );
    }
    if (jobsQuery.data === undefined && jobsQuery.isError) {
      return (
        <div className="p-4">
          <InlineError
            message={t("dashboard.queueLoadFailed", { message: getErrorMessage(jobsQuery.error) })}
            onRetry={() => void jobsQuery.refetch()}
          />
        </div>
      );
    }
    if (jobsQuery.data === undefined) {
      return isMobile ? (
        <div className="p-4">
          <JobCardSkeleton />
        </div>
      ) : (
        <JobsTableSkeleton />
      );
    }
    if (rows === "files") {
      return (
        <FileList
          entries={visibleEntries}
          emptyText={emptyText}
          rootLabel={rootLabel}
          onOpen={files.openFileKey}
          pendingReviewsByPath={transcription.pendingReviewsByPath}
        />
      );
    }
    if (!isMobile) {
      return (
        <JobsTableDesktop
          jobs={filteredJobs}
          currentJobId={currentJobId}
          selectedIds={selectedIds}
          setSelectedIds={setSelectedIds}
          onPreview={onPreview}
          onOpenLogs={onOpenLogs}
          onOpenDetails={onOpenDetails}
          onOpenFile={openFile}
          onTranslateFile={translateFile}
          queue={queue}
          emptyText={emptyText}
          leadingRows={files.visible.map((row) => <FileRowDesktop key={row.key} row={row} actions={files.actions} />)}
        />
      );
    }
    return (
      <div className="p-4">
        {filteredJobs.length === 0 && files.visible.length === 0 && (
          <EmptyHint
            text={emptyText}
            subtext={status === "queue" && !narrowed ? t("dashboard.queueEmptyHint") : undefined}
          />
        )}
        <PageWindowedList<MobileItem>
          items={[...files.visible, ...filteredJobs]}
          itemKey={(item) => ("key" in item ? `file:${item.key}` : `job:${item.id}`)}
          estimateSize={MOBILE_CARD_ESTIMATE}
          gap={MOBILE_CARD_GAP}
          renderItem={(item) =>
            "key" in item ? (
              <FileCardMobile row={item} actions={files.actions} />
            ) : (
              <JobCardMobile
                job={item}
                place={queue.get(item.id)}
                currentJobId={currentJobId}
                selected={selectedIds.has(item.id)}
                onToggleSelected={toggleSelectedJob}
                onPreview={onPreview}
                onOpenLogs={onOpenLogs}
                onOpenDetails={onOpenDetails}
                onOpenFile={openFile}
                onTranslateFile={translateFile}
              />
            )
          }
        />
      </div>
    );
  })();
  // A Library with nothing in it explains how to fill it instead of an empty table.
  const libraryEmpty =
    !jobsUnavailable &&
    libraryQuery.data !== undefined &&
    libraryQuery.data.complete !== false &&
    libraryQuery.data.files.length === 0 &&
    allJobs.length === 0;

  return (
    <div className="flex min-h-[50dvh] flex-1">
      <section aria-label={t("library.view.jobs")} className="min-w-0 flex-1">
        {libraryEmpty ? (
          <LibraryEmpty />
        ) : (
          <>
            {/* The search and status chips stay at the top while a long list scrolls under them. */}
            <div className="bg-canvas md:sticky md:top-[var(--page-header-h,0px)] md:z-10">
              <div className="flex items-center gap-2 border-b border-border px-4 pt-3">
                <div
                  role="group"
                  aria-label={t("library.view.jobs")}
                  className="flex shrink-0 rounded-sm border border-border p-1"
                >
                  {(["jobs", "files"] as const).map((layout) => (
                    <button
                      key={layout}
                      type="button"
                      aria-pressed={rows === layout}
                      onClick={() => onRowsChange(layout)}
                      className={`min-h-[36px] rounded-sm px-3 text-sm transition-colors duration-fast ${rows === layout ? "bg-text font-medium text-surface" : "text-muted hover:text-text"}`}
                    >
                      {t(`library.view.${layout}`)}
                    </button>
                  ))}
                </div>
                <label className="flex min-h-touch min-w-0 flex-1 items-center gap-2 rounded-sm border border-border bg-surface-raised px-3 focus-within:border-accent">
                  <Icon name="search" className="text-muted" />
                  <span className="sr-only">{t("library.searchLabel")}</span>
                  <input
                    ref={searchRef}
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t("library.search")}
                    className="min-w-0 flex-1 bg-transparent text-sm text-text outline-hidden placeholder:text-muted"
                  />
                  <kbd className="hidden rounded-sm border border-border px-1 font-mono text-xs text-muted sm:inline">
                    /
                  </kbd>
                </label>
              </div>
              {rows === "files" && jobsUnavailable && !jobsQuery.isError && (
                <p role="status" className="p-4 text-sm text-muted">
                  {t("errors.loading")} {t("library.jobsUnavailable")}
                </p>
              )}
              {rows === "files" && jobsUnavailable && jobsQuery.isError && (
                <div className="p-4">
                  <InlineError
                    message={`${t("dashboard.queueLoadFailed", { message: getErrorMessage(jobsQuery.error) })} ${t("library.jobsUnavailable")}`}
                    onRetry={() => void jobsQuery.refetch()}
                  />
                </div>
              )}
              {!(rows === "files" && jobsUnavailable) && (
                <div
                  ref={chipRowRef}
                  role="group"
                  aria-label={t("dashboard.filtersLabel")}
                  className="flex gap-2 overflow-x-auto border-b border-border px-4 py-3"
                >
                  {shownSegments.map((segment) => {
                    const selected = segment.key === status;
                    return (
                      <button
                        key={segment.key}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => onStatusChange(segment.key)}
                        className={`inline-flex min-h-touch shrink-0 items-center gap-2 rounded-full border px-4 text-sm transition-colors duration-fast ${selected ? "border-text bg-text text-surface" : "border-border bg-surface text-text hover:bg-surface-raised"}`}
                      >
                        {segment.label}
                        <span
                          className={`font-mono text-xs tabular-nums ${selected ? "text-surface" : segment.count === 0 ? "text-muted" : segment.color}`}
                        >
                          {segment.count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            {!(rows === "files" && jobsUnavailable) && (
              <QueueToolbar
                // The folder picker shares the sidebar's folder, so only the language is the panel's own filter.
                filtersActive={targetFilter !== "all"}
                folderFilter={folderFilter}
                targetFilter={targetFilter}
                folderOptions={allFolderOptions}
                targetOptions={allTargetOptions}
                onFolderFilterChange={setFolderFilter}
                onTargetFilterChange={setTargetFilter}
                onClearFilters={() => setTargetFilter("all")}
                // The bulk actions act on job rows; Files rows show none of them.
                visiblePendingIds={rows === "jobs" ? visiblePendingIds : []}
                visibleErrorIds={rows === "jobs" ? visibleErrorIds : []}
                visibleRetranslatableIds={rows === "jobs" ? visibleRetranslatableIds : []}
                finishedJobCount={rows === "jobs" ? finishedJobCount : 0}
                isRetryPending={retrySelectedMutation.isPending}
                isForcePending={forceSelectedMutation.isPending}
                onSelectVisiblePending={() => setSelectedIds((prev) => new Set([...prev, ...visiblePendingIds]))}
                onRetryVisibleErrors={handleRetryVisibleErrors}
                onRetranslateVisible={handleRetranslateVisible}
                onClearFinished={handleClearFinished}
                t={t}
              />
            )}
            {rows === "files" && (
              <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
                <label htmlFor="library-file-sort" className="text-xs text-muted">
                  {t("library.sort.label")}
                </label>
                <select
                  id="library-file-sort"
                  className={`${selectCls} max-w-full`}
                  value={fileSort}
                  onChange={(event) => onFileSortChange(event.target.value as FileSort)}
                >
                  <option value="name-asc">{t("library.sort.nameAsc")}</option>
                  <option value="name-desc">{t("library.sort.nameDesc")}</option>
                  <option value="date-desc">{t("library.sort.dateDesc")}</option>
                  <option value="date-asc">{t("library.sort.dateAsc")}</option>
                </select>
              </div>
            )}
            <SelectionBar
              count={selectedPendingCount}
              summaryLabel={t("dashboard.selectionSummary", { count: selectedPendingCount })}
              hintLabel={t("dashboard.selectionHint")}
              onClear={() => setSelectedIds(new Set())}
              clearLabel={t("dashboard.clearSelection")}
            >
              {!queueRunning && (
                <ActionButton
                  size="sm"
                  variant="success"
                  onClick={handleRunSelected}
                  busy={startSelectedMutation.isPending}
                >
                  {t("dashboard.runSelected", { count: selectedPendingCount })}
                </ActionButton>
              )}
              <ActionButton size="sm" onClick={handleRunNextSelected} busy={runNextSelectedMutation.isPending}>
                {t("dashboard.runNextSelected", { count: selectedPendingCount })}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="danger"
                onClick={handleDeleteSelected}
                busy={deleteSelectedMutation.isPending}
              >
                {t("dashboard.deleteSelected")}
              </ActionButton>
            </SelectionBar>
            {libraryQuery.isError && (
              <div className="p-4 pb-0">
                <InlineError
                  message={t("library.loadFailed", { message: getErrorMessage(libraryQuery.error) })}
                  onRetry={() => void libraryQuery.refetch()}
                />
              </div>
            )}
            {list}
          </>
        )}
      </section>
      {files.openItem && !jobsUnavailable && (
        <LibraryPanel
          item={files.openItem}
          jobsById={jobsById}
          transcriptionEnabled={transcriptionEnabled}
          transcription={transcription}
          onClose={files.closePanel}
          onPreview={onPreview}
          onQueued={files.handleQueued}
          onOpenJob={onOpenJob}
          translateRequest={files.translateRequest}
        />
      )}
    </div>
  );
}
