import { useCallback, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { str } from "../../lib/settings-value";
import {
  useIsMobile,
  useFolderTreeQuery,
  useJobsQuery,
  useLibraryQuery,
  useMutationWithInvalidation,
  useQueueStatusQuery,
  useSettingsQuery,
  useTranscriptionHistoryQuery,
} from "../../hooks";
import { useToast } from "../../ui/Toast";
import type { Job } from "../../types";
import { ActionButton, Drawer, PageHeader } from "../../ui/primitives";
import { Icon } from "../../ui/Icon";
import { RefreshButton } from "../../ui/RefreshButton";
import { LlmStatusPopover } from "../../app/LlmStatusPopover";
import { PreviewOverlay } from "../dashboard/PreviewOverlay";
import { JobDetailsDrawer } from "../dashboard/JobDetailsDrawer";
import { TranscriptionHistoryPanel } from "../dashboard/TranscriptionHistoryPanel";
import { useManualTranscription } from "../dashboard/useManualTranscription";
import { fileRows } from "./file-rows";
import { relativeFolder, toLibraryItems } from "./library-model";
import {
  dashboardSearchParams,
  openingStatus,
  parseDashboardParams,
  type DashboardParams,
  type DashboardView,
} from "./dashboard-params";
import { JobsView } from "./JobsView";
import { FolderHeader } from "./FolderHeader";
import { FolderTree } from "./FolderSidebar";
import { ResizableSidebar } from "./ResizableSidebar";
import { findFolderNode, folderStats, statsFor } from "./folder-scope";
import { QueueBand } from "./QueueBand";
import { QuickStart } from "./QuickStart";
import { ScanConfirmModal } from "./ScanConfirmModal";
import { ScanHoldBanner } from "./ScanHoldBanner";
import { NewFolderNotices } from "./NewFolderNotice";
import { FolderSettingsDrawer, type FolderSettingsTarget } from "../folders/FolderSettingsDrawer";
import { useScanFlow } from "./useScanFlow";
import { ScanWarning } from "./ScanWarning";

const TRANSCRIPTION_HISTORY_LIMIT = 8;

/** The home page: the queue, setup, and the Jobs or Transcriptions view chosen in the URL. */
export function LibraryPage() {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const { addToast } = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const libraryQuery = useLibraryQuery();
  const jobsQuery = useJobsQuery();
  const settingsQuery = useSettingsQuery();
  const queueStatusQuery = useQueueStatusQuery();
  const transcription = useManualTranscription();
  const scan = useScanFlow();
  const startQueueMutation = useMutationWithInvalidation(() => api.startQueue());
  const stopQueueMutation = useMutationWithInvalidation(() => api.stopQueue());
  const [previewJobId, setPreviewJobId] = useState<number | null>(null);
  const [previewSearch, setPreviewSearch] = useState("");
  const [detailsJobId, setDetailsJobId] = useState<number | null>(null);

  const settings = settingsQuery.data || {};
  const transcriptionEnabled = str(settings.transcription_enabled, "0") === "1";
  const autoTranslate = str(settings.auto_translate, "1") === "1";
  const transcriptionHistoryQuery = useTranscriptionHistoryQuery(transcriptionEnabled, TRANSCRIPTION_HISTORY_LIMIT);
  const transcriptionAttempts = transcriptionHistoryQuery.data?.attempts || [];

  const params = parseDashboardParams(searchParams);
  // A link or bookmark can name the Transcriptions view while transcription is off.
  const view: DashboardView = params.view === "transcriptions" && !transcriptionEnabled ? "jobs" : params.view;
  const setParams = useCallback(
    (patch: Partial<DashboardParams>) =>
      setSearchParams((current) => dashboardSearchParams({ ...parseDashboardParams(current), ...patch }), {
        replace: true,
      }),
    [setSearchParams],
  );

  const jobs: Job[] = useMemo(() => jobsQuery.data?.jobs ?? [], [jobsQuery.data]);
  const jobsById = useMemo(() => new Map(jobs.map((job) => [job.id, job])), [jobs]);
  const queuedJobs = jobs.filter((job) => job.status === "pending" || job.status === "translating").length;
  const status = openingStatus(params.status, queuedJobs);
  const queueRunning = Boolean(queueStatusQuery.data?.running ?? jobsQuery.data?.queueRunning ?? false);
  const waitingForGpu = queueStatusQuery.data?.waitingForGpu === true;
  const currentJobId = queueStatusQuery.data?.currentJobId ?? jobsQuery.data?.currentJobId ?? null;
  const mediaDir = str(settings._media_dir, "/media");
  const items = useMemo(() => toLibraryItems(libraryQuery.data?.files ?? [], mediaDir), [libraryQuery.data, mediaDir]);

  const fileRowCount = useMemo(() => fileRows(items, jobsById).length, [items, jobsById]);
  const folderTree = useFolderTreeQuery(view === "jobs");
  const stats = useMemo(
    () =>
      folderStats(
        items,
        jobs.map((job) => {
          const folder = relativeFolder(job.srt_path, mediaDir);
          // relativeFolder hands back the absolute directory for a file outside the media folder.
          return { status: job.status, folder: folder.startsWith("/") ? null : folder };
        }),
      ),
    [items, jobs, mediaDir],
  );
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [folderSettings, setFolderSettings] = useState<FolderSettingsTarget | null>(null);
  const openFolderSettings = useCallback(
    (folder: string) =>
      setFolderSettings({ folder, videoCount: findFolderNode(folderTree.data?.root, folder)?.counts.videos }),
    [folderTree.data],
  );
  const selectFolder = useCallback((folder: string) => setParams({ folder }), [setParams]);

  const reportFailure = (e: unknown) =>
    addToast(e instanceof Error ? e.message : t("dashboard.toast.actionFailed"), "error");
  const runAll = async () => {
    try {
      await startQueueMutation.mutateAsync();
      addToast(t("dashboard.toast.queueStarted"), "info");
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

  const openJob = useCallback(
    (jobId: number) => {
      setParams({ view: "jobs" });
      setDetailsJobId(jobId);
    },
    [setParams],
  );
  const openDetails = useCallback((job: Job) => setDetailsJobId(job.id), []);
  const openLogs = useCallback((jobId: number) => navigate(`/settings/logs?job=${jobId}`), [navigate]);
  // Read live so the drawer follows progress and status instead of showing the
  // row as it was when opened; it closes on its own if the job is deleted.
  const detailsJob = detailsJobId === null ? null : (jobsById.get(detailsJobId) ?? null);

  const tabs: { key: DashboardView; label: string; count?: number }[] = [
    // The same total as the view's All filter: jobs plus the files with no job yet.
    {
      key: "jobs",
      label: t("library.view.jobs"),
      count: jobsQuery.data === undefined || jobsQuery.isError ? undefined : jobs.length + fileRowCount,
    },
    ...(transcriptionEnabled
      ? [
          {
            key: "transcriptions" as const,
            label: t("library.view.transcriptions"),
            count: transcriptionAttempts.length,
          },
        ]
      : []),
  ];
  const files = libraryQuery.data?.files;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Phones show "Library" in the bottom tab bar and have no sidebar, so the
          title is screen-reader only there and the LLM status takes its place. */}
      <PageHeader
        title={t("nav.library")}
        titleHiddenBelowMd
        subtitle={files && files.length > 0 ? t("library.summary.files", { count: items.length }) : undefined}
        middle={
          isMobile ? (
            // Zero intrinsic width: the status line truncates beside the actions instead of wrapping them.
            <div className="w-0 min-w-full">
              <LlmStatusPopover placement="below" />
            </div>
          ) : undefined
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
              {scan.busy ? t("library.scanning") : t("library.scan")}
            </ActionButton>
          </>
        }
      />

      {libraryQuery.data?.complete === false && <ScanWarning errors={libraryQuery.data.errors ?? []} t={t} />}

      {(waitingForGpu || (jobsQuery.data !== undefined && !jobsQuery.isError)) && (
        <QueueBand
          jobs={jobs}
          batches={jobsQuery.data?.batches ?? []}
          queueRunning={queueRunning}
          waitingForGpu={waitingForGpu}
          onRunAll={() => void runAll()}
          onStop={() => void stop()}
          busy={startQueueMutation.isPending || stopQueueMutation.isPending}
        />
      )}
      <ScanHoldBanner />
      <NewFolderNotices onOpenSettings={openFolderSettings} />
      {jobsQuery.data !== undefined && !jobsQuery.isError && (
        <QuickStart
          jobs={jobs}
          queueRunning={queueRunning || waitingForGpu}
          onScan={() => void scan.start()}
          onRunAll={() => void runAll()}
        />
      )}
      {!autoTranslate && (
        <p className="shrink-0 border-b border-border px-4 py-2 text-xs text-muted">
          {t("dashboard.scanAutoTranslateOff")}
        </p>
      )}

      <div
        role="group"
        aria-label={t("library.view.jobs")}
        className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-4"
      >
        {tabs.map((tab) => {
          const selected = tab.key === view;
          return (
            <button
              key={tab.key}
              type="button"
              aria-pressed={selected}
              onClick={() => setParams({ view: tab.key })}
              className={`-mb-px inline-flex min-h-touch shrink-0 items-center gap-1 border-b-2 px-3 text-sm transition-colors duration-fast ${selected ? "border-accent font-medium text-text" : "border-transparent text-muted hover:text-text"}`}
            >
              {tab.label}
              {tab.count !== undefined && tab.count > 0 && <span className="text-xs text-faint">{tab.count}</span>}
            </button>
          );
        })}
      </div>

      {view === "jobs" && (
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
            {(params.folder !== "" || isMobile) && folderTree.data && (
              <FolderHeader
                folder={params.folder}
                stats={statsFor(stats, params.folder)}
                onSelect={selectFolder}
                onOpenTree={isMobile ? () => setFoldersOpen(true) : undefined}
                onOpenSettings={() => openFolderSettings(params.folder)}
              />
            )}
            <JobsView
              status={status}
              onStatusChange={(next) => setParams({ status: next })}
              rows={params.rows}
              onRowsChange={(rows) => setParams({ rows })}
              fileSort={params.sort}
              onFileSortChange={(sort) => setParams({ sort })}
              folder={params.folder}
              onFolderChange={selectFolder}
              queueRunning={queueRunning}
              currentJobId={currentJobId}
              onPreview={setPreviewJobId}
              onOpenDetails={openDetails}
              onOpenLogs={openLogs}
              items={items}
              transcription={transcription}
              transcriptionEnabled={transcriptionEnabled}
              onOpenJob={openJob}
            />
          </div>
        </div>
      )}
      <FolderSettingsDrawer target={folderSettings} onClose={() => setFolderSettings(null)} />
      {isMobile && folderTree.data && (
        <Drawer open={foldersOpen} onClose={() => setFoldersOpen(false)} title={t("library.folders.title")}>
          <FolderTree
            root={folderTree.data.root}
            selected={params.folder}
            stats={stats}
            onSelect={(folder) => {
              selectFolder(folder);
              setFoldersOpen(false);
            }}
          />
        </Drawer>
      )}
      {view === "transcriptions" && (
        <section aria-label={t("library.view.transcriptions")} className="flex-1">
          <TranscriptionHistoryPanel
            attempts={transcriptionAttempts}
            transcribingPath={transcription.transcribingPath}
            isRetryPending={transcription.isRetryPending}
            isTranscribePending={transcription.isTranscribePending}
            onRetry={transcription.handleRetryTranscription}
          />
        </section>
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
