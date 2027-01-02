import { useCallback, useId, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { getErrorMessage } from "../../lib";
import { str } from "../../lib/settings-value";
import {
  type LoadState,
  useIsMobile,
  useFolderTreeQuery,
  useJobsQuery,
  useLibraryQuery,
  useLoadState,
  useMutationWithInvalidation,
  useQueueStatusQuery,
  useSettingsQuery,
  useTasksQuery,
} from "../../hooks";
import { useToast } from "../../ui/Toast";
import type { DependencyWaitStatus } from "../../../shared/dependency-wait";
import type { Job } from "../../types";
import type { TranslationBatch } from "../../../shared/translation-batches";
import { ActionButton, Drawer, PageHeader, Tabs } from "../../ui/primitives";
import { InlineError, LoadRegion } from "../../ui/QueryState";
import { Icon } from "../../ui/Icon";
import { RefreshButton } from "../../ui/RefreshButton";
import { LlmStatusPopover } from "../../app/LlmStatusPopover";
import { PreviewOverlay } from "./PreviewOverlay";
import { JobDetailsDrawer } from "./JobDetailsDrawer";
import { useManualTranscription } from "./useManualTranscription";
import { FolderSettingsDrawer, type FolderSettingsTarget } from "../folders/FolderSettingsDrawer";
import { useFolderSettings } from "../folders/folder-model";
import { isScanned, parseFolders } from "../settings/media-sources/model";
import {
  DEFAULT_FILE_SORT,
  dashboardSearchParams,
  LIBRARY_VIEWS,
  parseDashboardParams,
  type DashboardParams,
  type FileSort,
} from "./dashboard-params";
import { rememberedFolderSort, rememberFolderSort } from "./folder-sort-memory";
import { FileList, FileListSkeleton } from "./FileList";
import { flagChecksOff } from "./flag-counts";
import { ExtractSubtitlesDialog } from "./ExtractSubtitlesDialog";
import { FolderHeader } from "./FolderHeader";
import { FolderTree } from "./FolderSidebar";
import { findFolderNode, statsFor } from "./folder-scope";
import { LibraryPanel } from "./LibraryPanel";
import { LibraryEmpty } from "./LibraryStates";
import { LibraryToolbar } from "./LibraryToolbar";
import { NewFolderNotices } from "./NewFolderNotice";
import { QueueBand, type QueueWait } from "./QueueBand";
import { QuickStart } from "./QuickStart";
import { setupState } from "./setup-state";
import { ResizableSidebar } from "./ResizableSidebar";
import { ScanConfirmModal } from "./ScanConfirmModal";
import { ScanHoldBanner } from "./ScanHoldBanner";
import { ScanWarning } from "./ScanWarning";
import { TranscriptionsView } from "./TranscriptionsView";
import { SelectionBar } from "./SelectionBar";
import { useBulkActions } from "./useBulkActions";
import { useFileSelection } from "./useFileSelection";
import { useFileRows } from "./useFileRows";
import { useScanFlow } from "./useScanFlow";

const NO_BATCHES: TranslationBatch[] = [];
const NO_WAITS: DependencyWaitStatus[] = [];

/**
 * The home page: every file in the library, one row each, with a chip per
 * language and for its transcription. The status chips filter the files by
 * what each needs next and count them; a row opens the file's panel.
 */
export function LibraryPage() {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const { addToast } = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const libraryQuery = useLibraryQuery();
  const jobsQuery = useJobsQuery();
  const settingsQuery = useSettingsQuery();
  const tasksQuery = useTasksQuery();
  const queueStatusQuery = useQueueStatusQuery();
  const folderTree = useFolderTreeQuery();
  const folders = useFolderSettings();
  const transcription = useManualTranscription();
  const scan = useScanFlow();
  const startQueueMutation = useMutationWithInvalidation(() => api.startQueue());
  const stopQueueMutation = useMutationWithInvalidation(() => api.stopQueue());
  const [previewJobId, setPreviewJobId] = useState<number | null>(null);
  const [previewSearch, setPreviewSearch] = useState("");
  const [detailsJobId, setDetailsJobId] = useState<number | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [extractingAll, setExtractingAll] = useState(false);
  const [folderSettings, setFolderSettings] = useState<FolderSettingsTarget | null>(null);
  const fileListId = useId();

  const settings = settingsQuery.data || {};
  const transcriptionEnabled = str(settings.transcription_enabled, "0") === "1";
  const mediaDir = str(settings._media_dir, "/media");
  const youtubeFolder = str(settings.youtube_download_dir, "YouTube");
  const params = parseDashboardParams(searchParams);
  const setParams = useCallback(
    (patch: Partial<DashboardParams>) =>
      setSearchParams(
        (current) => {
          const shown = parseDashboardParams(current);
          // A sort in the link belongs to the folder it was picked in: another folder opens with its own.
          const leavesFolder = patch.folder !== undefined && patch.folder !== shown.folder;
          return dashboardSearchParams({ ...shown, ...(leavesFolder ? { sort: null } : {}), ...patch });
        },
        { replace: true },
      ),
    [setSearchParams],
  );
  // Read once per folder visit: a pick made in another tab must not reorder a list that is already open.
  const remembered = useMemo(() => rememberedFolderSort(params.folder), [params.folder]);
  const sort = params.sort ?? remembered ?? DEFAULT_FILE_SORT;
  const pickSort = (picked: FileSort) => {
    rememberFolderSort(params.folder, picked);
    setParams({ sort: picked });
  };
  const selectFolder = useCallback((folder: string) => setParams({ folder }), [setParams]);

  const jobs: Job[] = useMemo(() => jobsQuery.data?.jobs ?? [], [jobsQuery.data]);
  const setup = setupState(settingsQuery.data, tasksQuery.data, jobs, libraryQuery.data?.files);
  const scanLoad = useLoadState(libraryQuery);
  const jobsLoad = useLoadState(jobsQuery);
  const statusesUnavailable = jobsLoad.kind === "failed";
  // The list is the scan's files: it waits for the scan, and for their job statuses unless those failed.
  const filesLoad: LoadState =
    scanLoad.kind === "ready" && jobsLoad.kind === "loading" ? { kind: "loading" } : scanLoad;
  const filesReady = filesLoad.kind === "ready";
  const { jobsById, queue, rows, stats, inFolder, languages, counts, status, shown } = useFileRows({
    files: libraryQuery.data?.files,
    jobRowMtimes: libraryQuery.data?.jobRowMtimes,
    missingJobPaths: libraryQuery.data?.missingJobPaths,
    scannedAt: libraryQuery.data?.scannedAt,
    jobs,
    batches: jobsQuery.data?.batches ?? NO_BATCHES,
    mediaDir,
    params,
    sort,
    query,
    statusesUnavailable,
    progress: transcription.transcriptionProgressByPath,
  });
  const languageName = languages.find((option) => option.code === params.language)?.name ?? null;
  const bulk = useBulkActions({ shown, inFolder, jobsById, scope: { folder: params.folder, language: languageName } });
  const selection = useFileSelection({
    view: [params.folder, params.language, status, query].join("\n"),
    shown,
    jobsById,
    queue,
    transcription: transcriptionEnabled ? transcription : null,
  });
  const picking = filesReady && !statusesUnavailable;
  const libraryEmpty = picking && libraryQuery.isSuccess && libraryQuery.data.complete !== false && rows.length === 0;

  const queueRunning = Boolean(queueStatusQuery.data?.running ?? jobsQuery.data?.queueRunning ?? false);
  const waitingFor: QueueWait = queueStatusQuery.data?.waitingForGpu
    ? "gpu"
    : queueStatusQuery.data?.waitingForConnection
      ? "connection"
      : null;
  const dependencyWaits = queueStatusQuery.data?.dependencyWaits ?? NO_WAITS;
  const pickAll =
    picking && selection.rows.length < shown.length
      ? [{ label: t("library.selection.selectAll", { count: shown.length }), onClick: selection.pickAll }]
      : [];
  const reportFailure = (e: unknown) =>
    addToast(e instanceof Error ? e.message : t("dashboard.toast.actionFailed"), "error");
  const runAll = async () => {
    try {
      const { outcome } = await startQueueMutation.mutateAsync();
      addToast(t(outcome === "joined" ? "dashboard.toast.queueJoined" : "dashboard.toast.queueStarted"), "info");
    } catch (e) {
      reportFailure(e);
    }
  };
  const stop = async () => {
    try {
      await stopQueueMutation.mutateAsync();
    } catch (e) {
      reportFailure(e);
    }
  };

  const openFolderSettings = useCallback(
    (folder: string) =>
      setFolderSettings({ folder, videoCount: findFolderNode(folderTree.data?.root, folder)?.counts.videos }),
    [folderTree.data],
  );
  const openLogs = useCallback((jobId: number) => navigate(`/settings/logs?job=${jobId}`), [navigate]);
  // Read live so the drawer follows progress and status instead of showing the
  // row as it was when opened; it closes on its own if the job is deleted.
  const detailsJob = detailsJobId === null ? null : (jobsById.get(detailsJobId) ?? null);
  const openItem = openKey === null ? undefined : rows.find((row) => row.item.key === openKey)?.item;
  const folderName = params.folder === "" ? t("library.folders.all") : params.folder.split("/").pop();
  const scanned = isScanned(parseFolders(str(settingsQuery.data?.scan_exclude_folders)), params.folder);
  const emptyText = query.trim()
    ? t("library.noResults.title", { query: query.trim() })
    : scanned
      ? t(`dashboard.empty.${status}`)
      : t("library.folders.notScannedEmpty");
  const flagsOff = settingsQuery.isSuccess && !folders.isLoading && flagChecksOff(folders.resolve(params.folder));
  const emptySubtext =
    status === "needsLook" && !query.trim()
      ? t(flagsOff ? "dashboard.empty.needsLookOff" : "dashboard.empty.needsLookHint")
      : undefined;
  // A link can name the Transcriptions view while transcription is off; until the settings say, it is kept.
  const transcriptionsShown = settingsQuery.isPending ? params.view === "transcriptions" : transcriptionEnabled;
  const view = transcriptionsShown ? params.view : "files";
  const viewTabs = transcriptionsShown && (
    <Tabs
      tabs={LIBRARY_VIEWS.map((key) => ({ key, label: t(`library.view.${key}`) }))}
      activeKey={view}
      onSelect={(key) => setParams({ view: LIBRARY_VIEWS.find((candidate) => candidate === key) ?? "files" })}
    />
  );
  // In a folder its header has this button; the whole library shows no header beside the list.
  const extractAll =
    !isMobile && params.folder === ""
      ? [{ label: t("library.extract.open"), onClick: () => setExtractingAll(true) }]
      : [];
  const folderHeader = folderTree.data && (
    <FolderHeader
      folder={params.folder}
      scanned={scanned}
      stats={stats && statsFor(stats, params.folder)}
      onSelect={selectFolder}
      onOpenSettings={() => openFolderSettings(params.folder)}
    />
  );

  return (
    <div className="flex min-h-full flex-col">
      {/* Phones show "Library" in the bottom tab bar and have no sidebar, so the
          title is screen-reader only there and the LLM status takes its place. */}
      <PageHeader
        title={t("nav.library")}
        titleHiddenBelowMd
        subtitle={stats && rows.length > 0 ? t("library.summary.files", { count: rows.length }) : undefined}
        middle={
          isMobile ? (
            // Zero intrinsic width: the status line truncates beside the actions instead of wrapping them.
            <div className="w-0 min-w-full">
              <LlmStatusPopover placement="below" />
            </div>
          ) : (
            viewTabs || undefined
          )
        }
        actions={
          <>
            <RefreshButton
              busy={libraryQuery.isFetching}
              onClick={() => void libraryQuery.refetch()}
              labelHiddenBelowMd
            />
            <Link
              to="/convert"
              className="inline-flex min-h-touch min-w-touch items-center justify-center gap-2 rounded-sm border border-border bg-surface px-3 text-sm font-medium text-text transition-colors duration-fast hover:bg-surface-raised"
            >
              <Icon name="upload" />
              <span className="sr-only md:not-sr-only">{t("library.upload")}</span>
            </Link>
            <ActionButton size="md" onClick={() => void scan.start()} busy={scan.busy}>
              {scan.busy
                ? t("library.scanning")
                : t(
                    setup.previewOnly && setup.connection && setup.targets && jobsQuery.data
                      ? "library.reviewScan"
                      : "library.scan",
                  )}
            </ActionButton>
          </>
        }
      />

      {libraryQuery.data?.complete === false && <ScanWarning errors={libraryQuery.data.errors ?? []} t={t} />}
      {(waitingFor !== null || dependencyWaits.length > 0 || jobsQuery.data !== undefined) && (
        <QueueBand
          jobs={jobs}
          batches={jobsQuery.data?.batches ?? []}
          extraction={jobsQuery.data?.extraction}
          queueRunning={queueRunning}
          runOnly={queueStatusQuery.data?.runOnly ?? null}
          waitingFor={waitingFor}
          dependencyWaits={dependencyWaits}
          onRunAll={() => void runAll()}
          onStop={() => void stop()}
          busy={startQueueMutation.isPending || stopQueueMutation.isPending}
          hideWhenIdle={isMobile}
        />
      )}
      <ScanHoldBanner />
      <NewFolderNotices onOpenSettings={openFolderSettings} />
      {view === "files" && jobsQuery.data && settingsQuery.data && tasksQuery.data && (
        <QuickStart setup={setup} hasDoneJob={jobs.some((job) => job.status === "done")} />
      )}

      {isMobile && viewTabs && <div className="shrink-0 border-b border-border px-4 py-2">{viewTabs}</div>}

      {view === "transcriptions" ? (
        <section data-testid="primary-content" aria-label={t("library.view.transcriptions")} className="flex-1">
          <TranscriptionsView
            enabled={transcriptionEnabled}
            transcription={transcription}
            onShowVideos={() => setParams({ view: "files", status: "needsTranscription" })}
          />
        </section>
      ) : libraryEmpty ? (
        <LibraryEmpty />
      ) : (
        <div className="flex min-h-0 flex-1">
          {/* Reserve the user's folder pane width while its tree is loading. */}
          {!isMobile && (folderTree.data || folderTree.isPending) && (
            <ResizableSidebar>
              {folderTree.data ? (
                <FolderTree
                  root={folderTree.data.root}
                  selected={params.folder}
                  stats={stats}
                  onSelect={selectFolder}
                  youtubeFolder={youtubeFolder}
                />
              ) : (
                <div aria-hidden="true" className="space-y-3 p-4">
                  <div className="h-3 w-20 rounded-sm bg-surface-highlight" />
                  <div className="h-3 w-28 rounded-sm bg-surface-highlight" />
                </div>
              )}
            </ResizableSidebar>
          )}
          <div className="flex min-w-0 flex-1 flex-col">
            {!isMobile && params.folder !== "" && folderHeader}
            <div className="flex min-h-0 flex-1">
              <div className="flex min-w-0 flex-1 flex-col">
                {/* The search, chips and selection stay at the top while a long list scrolls under them. */}
                <div className="md:sticky md:top-[var(--page-header-h,0px)] md:z-10">
                  <LibraryToolbar
                    query={query}
                    onQueryChange={setQuery}
                    sort={sort}
                    onSortChange={pickSort}
                    status={status}
                    onStatusChange={(next) => setParams({ status: next })}
                    counts={picking ? counts : null}
                    language={params.language}
                    languages={filesReady ? languages : []}
                    onLanguageChange={(language) => setParams({ language })}
                    bulkActions={picking ? [...pickAll, ...bulk.menu, ...extractAll] : []}
                    folderName={isMobile ? folderName : undefined}
                    onOpenFolders={() => setFoldersOpen(true)}
                  />
                  {picking && (
                    <SelectionBar
                      selection={selection}
                      total={shown.length}
                      canRun={!queueRunning && waitingFor === null}
                      focusOnClose={fileListId}
                    />
                  )}
                </div>
                {(status === "error" || status === "attention") && bulk.failed > 0 && picking && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
                    <p className="text-sm text-danger">{t("library.panel.failed", { count: bulk.failed })}</p>
                    <ActionButton
                      size="sm"
                      variant="warning"
                      busy={bulk.retrying}
                      onClick={() => void bulk.retryFailed()}
                    >
                      {bulk.failed === 1
                        ? t("library.panel.retry")
                        : t("library.panel.retryAll", { count: bulk.failed })}
                    </ActionButton>
                  </div>
                )}
                {statusesUnavailable && (
                  <div className="p-4 pb-0">
                    <InlineError
                      message={`${t("dashboard.queueLoadFailed", { message: getErrorMessage(jobsQuery.error) })} ${t("library.jobsUnavailable")}`}
                      onRetry={() => void jobsQuery.refetch()}
                    />
                  </div>
                )}
                <LoadRegion
                  id={fileListId}
                  state={filesLoad}
                  label={t("library.view.files")}
                  skeleton={<FileListSkeleton />}
                  loadFailed={(message) => t("library.loadFailed", { message })}
                  refreshFailed={(message) => t("library.refreshFailed", { message })}
                  onRetry={() => libraryQuery.refetch()}
                  errorClassName="p-4 pb-0"
                >
                  <div data-testid="primary-content">
                    <FileList
                      rows={shown}
                      jobsById={jobsById}
                      transcription={transcription}
                      transcriptionEnabled={transcriptionEnabled}
                      openKey={openKey}
                      onOpen={setOpenKey}
                      onPreview={setPreviewJobId}
                      emptyText={emptyText}
                      emptySubtext={emptySubtext}
                      statusesUnavailable={statusesUnavailable}
                      selection={picking ? selection : undefined}
                    />
                  </div>
                </LoadRegion>
                {/* On a phone the selection bar floats over the end of the list; this keeps the last rows above it. */}
                {picking && selection.rows.length > 0 && (
                  <div aria-hidden="true" className="h-selection-bar shrink-0 md:hidden" />
                )}
              </div>
              {openItem && picking && (
                <LibraryPanel
                  item={openItem}
                  jobsById={jobsById}
                  queue={queue}
                  transcriptionEnabled={transcriptionEnabled}
                  transcription={transcription}
                  onClose={() => setOpenKey(null)}
                  onPreview={setPreviewJobId}
                  onOpenJob={setDetailsJobId}
                  onOpenFolderSettings={openFolderSettings}
                />
              )}
            </div>
          </div>
        </div>
      )}

      <FolderSettingsDrawer target={folderSettings} onClose={() => setFolderSettings(null)} />
      {extractingAll && <ExtractSubtitlesDialog target={{ folder: "" }} onClose={() => setExtractingAll(false)} />}
      {isMobile && (
        <Drawer open={foldersOpen} onClose={() => setFoldersOpen(false)} title={t("library.folders.title")}>
          <div className="space-y-3">
            {folderHeader}
            {folderTree.data && (
              <FolderTree
                root={folderTree.data.root}
                selected={params.folder}
                stats={stats}
                youtubeFolder={youtubeFolder}
                onSelect={(folder) => {
                  selectFolder(folder);
                  setFoldersOpen(false);
                }}
              />
            )}
          </div>
        </Drawer>
      )}
      <JobDetailsDrawer
        job={detailsJob}
        open={detailsJob !== null}
        onClose={() => setDetailsJobId(null)}
        onOpenLogs={openLogs}
      />
      {scan.plan && (
        <ScanConfirmModal scanPlan={scan.plan} onClose={scan.cancel} onConfirm={() => void scan.confirm()} t={t} />
      )}
      {previewJobId !== null && (
        <PreviewOverlay
          jobId={previewJobId}
          previewSearch={previewSearch}
          setPreviewSearch={setPreviewSearch}
          onClose={() => {
            setPreviewJobId(null);
            setPreviewSearch("");
          }}
        />
      )}
    </div>
  );
}
