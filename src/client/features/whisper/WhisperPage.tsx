import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "../../i18n";
import { Link } from "react-router-dom";
import * as api from "../../api";
import { getErrorMessage } from "../../lib";
import { useToast } from "../../ui/Toast";
import { useConfirm } from "../../ui/ConfirmModal";
import {
  LIBRARY_QUERY_KEY,
  useLibraryQuery,
  useLoadState,
  useMutationWithInvalidation,
  useModelDownload,
  useSettingsQuery,
  useTranscriptionHealthQuery,
  useTranscriptionHistoryQuery,
  useTranscriptionWorkQuery,
  useWhisperModelsQuery,
  useIsMobile,
} from "../../hooks";
import type { ScannedFile, TranscriptionHistoryEntry, WhisperModel } from "../../types";
import { buildFolderTree } from "./folderTree";
import { filterLibraryFiles } from "./libraryFilter";
import type { SortBy, SortDir } from "./folderTree";
import { collectFolderPaths } from "../../ui/file-tree/build";
import { usePersistedExpansion } from "../../ui/file-tree/use-persisted-expansion";
import { useDrillDown } from "../../ui/file-tree/use-drill-down";
import { TranscriptionHistoryPanel } from "../library/TranscriptionHistoryPanel";
import { str } from "../../lib/settings-value";
import { useModelGate } from "./useModelGate";
import { RunOptionsSection } from "./RunOptionsSection";
import { AutoTranscriptionControl } from "./AutoTranscriptionControl";
import { LibraryPicker } from "./LibraryPicker";
import { AudioTrackPicker } from "./AudioTrackPicker";
import { TranscriptionProcessingPanel } from "./TranscriptionProcessingPanel";
import { InlineError, LoadRegion } from "../../ui/QueryState";

import { descriptorsFrom, transcriptionHost } from "./whisper-shared";
import { PageHeader } from "../../ui/primitives";
import { Icon } from "../../ui/Icon";
import { cancellableBatchIds } from "./work-batch.js";

const validSortBy = (value: unknown): SortBy => (value === "name" || value === "date" ? value : "date");
const validSortDir = (value: unknown): SortDir => (value === "asc" || value === "desc" ? value : "desc");

export function WhisperPage() {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const settingsQuery = useSettingsQuery();
  const settingsLoad = useLoadState(settingsQuery);
  const settings = (settingsQuery.data ?? {}) as Record<string, unknown>;
  const workQuery = useTranscriptionWorkQuery();
  const work = workQuery.data?.items ?? [];
  const backendConfigured = Boolean(str(settings.transcription_backend_url));
  const scribeCrate = settings.transcription_provider === "scribecrate";
  const enabled = str(settings.transcription_enabled, "0") === "1";
  const mediaDir = str(settings._media_dir, "/media");

  const healthQuery = useTranscriptionHealthQuery(backendConfigured);
  const historyQuery = useTranscriptionHistoryQuery(true, 20);
  const historyLoad = useLoadState(historyQuery);
  const attempts = historyQuery.data?.attempts ?? [];
  const caps = healthQuery.data?.health?.capabilities;
  const serverModel = healthQuery.data?.health?.service === "scribecrate" ? caps?.models?.[0] : undefined;

  // One retry at a time: the panel disables Retry while this is set, so a
  // second click cannot start an overlapping run of the same file.
  const [retryingPath, setRetryingPath] = useState<string | null>(null);
  const onRetry = async (attempt: TranscriptionHistoryEntry) => {
    if (retryingPath) return;
    setRetryingPath(attempt.inputPath);
    try {
      await api.queueTranscriptionWork([
        {
          kind: "file",
          input: attempt.inputPath,
          request: {
            postAction: attempt.postAction,
            outputFormat: attempt.outputFormat,
            ...(attempt.provider !== "scribecrate" && {
              model: attempt.model,
              device: attempt.device,
              computeType: attempt.computeType,
            }),
            language: attempt.language,
            advancedOptions: attempt.advancedOptions,
            audioStreamIndex: attempt.audioStreamIndex,
            audioOnlyUpload: attempt.audioOnlyUpload,
            overwrite: attempt.overwrite === true,
          },
        },
      ]);
      void workQuery.refetch();
    } catch (e: unknown) {
      addToast(t("transcriptionHistory.retryFailed", { message: getErrorMessage(e) }), "error");
    } finally {
      setRetryingPath(null);
    }
  };

  // History clearing only drops list entries — subtitle files on disk are kept,
  // and the server refuses to clear attempts that are still running.
  const clearHistoryMutation = useMutationWithInvalidation(() => api.clearTranscriptionHistory());
  const removeAttemptMutation = useMutationWithInvalidation((id: string) => api.deleteTranscriptionAttempt(id));
  const [removingId, setRemovingId] = useState<string | null>(null);

  const onClearHistory = async () => {
    const clearable = attempts.filter((attempt) => attempt.status !== "running").length;
    if (clearable === 0) return;
    const ok = await confirm({
      title: t("transcriptionHistory.clearTitle"),
      message: t("transcriptionHistory.clearConfirm", { count: clearable }),
      confirmLabel: t("transcriptionHistory.clear"),
    });
    if (!ok) return;
    try {
      const result = await clearHistoryMutation.mutateAsync();
      addToast(t("transcriptionHistory.cleared", { count: result.removed }), "success");
    } catch (e: unknown) {
      addToast(t("transcriptionHistory.clearFailed", { message: getErrorMessage(e) }), "error");
    }
    historyQuery.refetch();
  };

  // Submit the entire retry set in one request; the server persists and drains it.
  const onRetryAllFailed = async (targets: TranscriptionHistoryEntry[]) => {
    if (retryingPath) return;
    try {
      await api.queueTranscriptionWork(
        targets.map((target) => ({
          kind: "file",
          input: target.inputPath,
          request: {
            postAction: target.postAction,
            outputFormat: target.outputFormat,
            ...(target.provider !== "scribecrate" && {
              model: target.model,
              device: target.device,
              computeType: target.computeType,
            }),
            language: target.language,
            advancedOptions: target.advancedOptions,
            audioStreamIndex: target.audioStreamIndex,
            audioOnlyUpload: target.audioOnlyUpload,
            overwrite: target.overwrite === true,
          },
        })),
      );
      void workQuery.refetch();
    } catch (e: unknown) {
      addToast(t("transcriptionHistory.retryFailed", { message: getErrorMessage(e) }), "error");
    }
  };

  const onRemoveAttempt = async (attempt: TranscriptionHistoryEntry) => {
    setRemovingId(attempt.id);
    try {
      await removeAttemptMutation.mutateAsync(attempt.id);
    } catch (e: unknown) {
      addToast(t("transcriptionHistory.clearFailed", { message: getErrorMessage(e) }), "error");
    } finally {
      setRemovingId(null);
    }
    historyQuery.refetch();
  };

  // Whisper models list — used to check downloaded flag before running.
  // Only query when the backend is configured; the models endpoint proxies to
  // the whisper backend and will 502 if it's not reachable.
  const modelsQuery = useWhisperModelsQuery(backendConfigured && enabled && !scribeCrate);
  const whisperModels: WhisperModel[] = modelsQuery.data?.models ?? [];

  // Live download progress state + the downloadModel action.
  const { downloads: modelDownloads, downloadModel } = useModelDownload();

  // Library file list (non-mutating preview scan of MEDIA_DIR).
  const queryClient = useQueryClient();
  const completedWork = useRef(new Set<string>());
  useEffect(() => {
    const finished = (workQuery.data?.items ?? []).filter(
      (item) => item.kind === "file" && item.status === "succeeded",
    );
    if (finished.some((item) => !completedWork.current.has(item.id))) {
      for (const item of finished) completedWork.current.add(item.id);
      void queryClient.invalidateQueries({ queryKey: LIBRARY_QUERY_KEY });
    }
  }, [workQuery.data, queryClient]);
  const scanQuery = useLibraryQuery(enabled && backendConfigured);
  const videoFiles: ScannedFile[] = useMemo(
    () => (scanQuery.data?.files ?? []).filter((f) => Boolean(f.videoPath)),
    [scanQuery.data],
  );

  // Sort controls: key (name or date) and direction. Re-sorting is memo-only —
  // no refetch needed. Defaults: newest files first.
  const [libraryQuery, setLibraryQuery] = useState("");
  const [hideWithSubtitles, setHideWithSubtitles] = useState(false);
  const [sortBy, setSortBy] = useState<SortBy>("date");
  const [sortDir, setSortDir] = useState<SortDir>("desc");

  // Build a navigable folder tree from the file paths so subfolders can be
  // expanded and selected individually (not collapsed into one top-level group).
  // Filter before the tree is built so empty folders drop out with their files.
  const visibleFiles = useMemo(
    () => filterLibraryFiles(videoFiles, { query: libraryQuery, hideWithSubtitles }),
    [videoFiles, libraryQuery, hideWithSubtitles],
  );
  const isFiltered = visibleFiles.length !== videoFiles.length;
  const tree = useMemo(
    () => buildFolderTree(visibleFiles, sortBy, sortDir, mediaDir),
    [visibleFiles, sortBy, sortDir, mediaDir],
  );

  // Expand/collapse is persisted per folder in localStorage (default collapsed)
  // and pruned against the folders present after each scan. Prune against the
  // unfiltered tree so narrowing the filter can't silently discard state.
  const fullTree = useMemo(
    () => buildFolderTree(videoFiles, sortBy, sortDir, mediaDir),
    [videoFiles, sortBy, sortDir, mediaDir],
  );
  const folderPaths = useMemo(() => collectFolderPaths(fullTree.children), [fullTree]);
  const expansion = usePersistedExpansion("whisper", folderPaths);
  // Text filter switches to a flat list, so the tree (and drill-down) only
  // drives the unfiltered / subtitle-toggle views.
  const filterActive = libraryQuery.trim().length > 0;
  const drill = useDrillDown(tree.children, isMobile && !filterActive);

  // Keep selections when navigating or filtering, but use only the files in
  // the current view for the count, Select all, and submission.
  const scopedFiles = filterActive ? visibleFiles : (drill.current?.allFiles ?? visibleFiles);
  const visiblePaths = useMemo(() => new Set(scopedFiles.map((f) => f.videoPath as string)), [scopedFiles]);

  // Per-run options (default from Settings + advertised capabilities).
  const [model, setModel] = useState("");
  const [device, setDevice] = useState("");
  const [language, setLanguage] = useState("");
  const modelDescriptors = useMemo(() => descriptorsFrom(caps), [caps]);
  const host = transcriptionHost(caps);
  const deviceOptions = caps?.devices?.length ? caps.devices : ["cpu"];
  const eff = (v: string, fallbackKey: string, fb: string) => v || str(settings[fallbackKey], fb);
  const effModel = eff(model, "transcription_model", "small");
  const effDevice = eff(device, "transcription_device", "cpu");
  const effLang = eff(language, "transcription_language", "auto");

  // Whisper-section selectors are write-through: changing one updates local state
  // for instant UI and persists to settings so it survives a reload (these all
  // fall back to the saved setting via eff()).
  const persistSetting = useMutationWithInvalidation((patch: Record<string, string>) => api.saveSettings(patch));
  const saveSetting = useCallback(
    (key: string, value: string) => {
      persistSetting.mutate({ [key]: value });
    },
    [persistSetting],
  );

  useEffect(() => {
    if (!settingsQuery.isSuccess) return;
    setSortBy(validSortBy(settings.transcription_sort_by));
    setSortDir(validSortDir(settings.transcription_sort_dir));
  }, [settings.transcription_sort_by, settings.transcription_sort_dir, settingsQuery.isSuccess]);

  const handleSortByChange = useCallback(
    (value: SortBy) => {
      setSortBy(value);
      saveSetting("transcription_sort_by", value);
    },
    [saveSetting],
  );

  const toggleSortDir = useCallback(() => {
    setSortDir((current) => {
      const next: SortDir = current === "asc" ? "desc" : "asc";
      saveSetting("transcription_sort_dir", next);
      return next;
    });
  }, [saveSetting]);

  // Model download/confirm gate — see useModelGate for the isModelDownloaded /
  // confirmAndDownload / ensureModelDownloaded / handleModelChange logic.
  const { isModelDownloaded, ensureModelDownloaded, handleModelChange } = useModelGate({
    whisperModels,
    modelsQuery,
    modelDownloads,
    downloadModel,
    model,
    setModel,
    saveSetting,
    confirm,
    addToast,
    t,
  });

  // Run-options change handlers: write-through to local state + persisted setting.
  const handleLanguageChange = useCallback(
    (value: string) => {
      setLanguage(value);
      saveSetting("transcription_language", value);
    },
    [saveSetting],
  );

  const handleDeviceChange = useCallback(
    (newDevice: string) => {
      setDevice(newDevice);
      saveSetting("transcription_device", newDevice);
    },
    [saveSetting],
  );

  const [audioTrack, setAudioTrack] = useState<{ input: string; index: number }>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selectedVisible = useMemo(
    () => Array.from(selected).filter((path) => visiblePaths.has(path)),
    [selected, visiblePaths],
  );

  const singleInput = selectedVisible.length === 1 ? selectedVisible[0] : undefined;
  const activeWork = work.filter(
    (item) => item.kind === "file" && (item.status === "queued" || item.status === "running"),
  );
  const running = activeWork.length > 0;
  const activePath = activeWork.find((item) => item.status === "running")?.input ?? null;
  const currentBatch = activeWork.length ? work.filter((item) => item.batchId === activeWork[0].batchId) : [];
  const progress = running
    ? {
        done: currentBatch.filter((item) => !["queued", "running"].includes(item.status)).length,
        total: currentBatch.length,
      }
    : null;
  const fileProgress = Object.fromEntries(
    work
      .filter((item) => item.kind === "file")
      .map((item) => [
        item.input,
        {
          pct: item.progress,
          done: item.status === "succeeded",
          error: item.status === "failed",
          cancelled: item.status === "cancelled",
          phase: item.status === "queued" ? "waiting_for_gpu" : undefined,
        },
      ]),
  );
  const cancelBatch = async () => {
    try {
      await Promise.all(
        cancellableBatchIds(work, currentBatch[0]?.batchId).map((id) => api.cancelTranscriptionWork(id)),
      );
    } catch (error) {
      addToast(getErrorMessage(error), "error");
    } finally {
      void workQuery.refetch();
    }
  };

  // Drop stale selections when the library refetches (a file may be gone).
  useEffect(() => {
    const present = new Set(videoFiles.map((f) => f.videoPath as string));
    setSelected((prev) => {
      const next = new Set(Array.from(prev).filter((p) => present.has(p)));
      return next.size === prev.size ? prev : next;
    });
  }, [videoFiles]);

  const toggle = (vp: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(vp)) next.delete(vp);
      else next.add(vp);
      return next;
    });
  const toggleFolder = (paths: string[]) => {
    const allSelected = paths.length > 0 && paths.every((p) => selected.has(p));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const p of paths) {
        if (allSelected) next.delete(p);
        else next.add(p);
      }
      return next;
    });
  };
  const selectAll = () => setSelected(new Set(visiblePaths));

  const transcribeSelected = async () => {
    const paths = selectedVisible;
    if (paths.length === 0 || running) return;

    const inputs = paths.map((videoPath) => ({
      kind: "file" as const,
      input: videoPath,
      request: {
        ...(!scribeCrate && { model: effModel, device: effDevice }),
        language: effLang,
        postAction: "transcribe_only",
        audioStreamIndex: singleInput === videoPath && audioTrack?.input === videoPath ? audioTrack.index : undefined,
      },
    }));

    try {
      if (!scribeCrate && !(await ensureModelDownloaded(effModel))) return;
    } catch (e) {
      addToast(getErrorMessage(e), "error");
      return;
    }

    const withSubs = scopedFiles.filter((f) => f.videoPath && paths.includes(f.videoPath) && f.subtitles.length > 0);
    // Reaching the run means the user agreed to replace these videos' subtitles.
    const overwritten = new Set(withSubs.map((f) => f.videoPath as string));
    if (withSubs.length > 0) {
      const ok = await confirm({
        title: t("whisper.overwriteTitle"),
        message: t("whisper.overwriteConfirm", { count: withSubs.length }),
      });
      if (!ok) return;
    }
    try {
      await api.queueTranscriptionWork(
        inputs.map((entry) => ({
          ...entry,
          request: { ...entry.request, overwrite: overwritten.has(entry.input) },
        })),
      );
      await workQuery.refetch();
      setAudioTrack(undefined);
      setSelected(new Set());
    } catch (e: unknown) {
      addToast(getErrorMessage(e), "error");
    }
  };

  const downloadsActive = !scribeCrate && Object.values(modelDownloads).some((dl) => dl.active);

  return (
    <div className="flex h-full flex-col">
      <PageHeader title={t("nav.whisper")} />
      <div className="flex-1 overflow-auto">
        <div className={`mx-auto w-full max-w-[1100px] space-y-4 ${isMobile ? "p-3 pb-24" : "p-6"}`}>
          <p className="text-sm text-muted">{t("whisper.subtitle")}</p>

          <LoadRegion
            state={settingsLoad}
            label={t("settings.transcription.title")}
            skeleton={<RunOptionsSkeleton />}
            loadFailed={(message) => t("whisper.settingsLoadFailed", { message })}
            refreshFailed={(message) => t("whisper.settingsRefreshFailed", { message })}
            onRetry={() => settingsQuery.refetch()}
            className="space-y-4"
          >
            {!enabled && (
              <div className="rounded-md border border-warning-line bg-warning-soft px-4 py-3 text-sm text-warning">
                <Icon name="warning" /> {t("whisper.disabledNotice")}{" "}
                <Link to="/settings" className="underline">
                  {t("whisper.openSettings")}
                </Link>
              </div>
            )}

            {/* Enabled but no backend URL saved: without this the whole picker is
          hidden with no explanation of why. */}
            {enabled && !backendConfigured && (
              <div className="rounded-md border border-warning-line bg-warning-soft px-4 py-3 text-sm text-warning">
                <Icon name="warning" /> {t("whisper.backendNotConfigured")}{" "}
                <Link to="/settings" className="underline">
                  {t("whisper.openSettings")}
                </Link>
              </div>
            )}

            {enabled && backendConfigured && (
              <>
                {!scribeCrate && modelsQuery.isError && (
                  <InlineError message={t("whisper.modelsLoadFailed")} onRetry={() => void modelsQuery.refetch()} />
                )}

                {/* ── 1. Run options ─────────────────────────────────────────────
              Everyday knobs stay visible; the device is an expert setting
              and lives behind the Advanced disclosure. */}
                <RunOptionsSection
                  managedModel={scribeCrate ? ["ScribeCrate", serverModel].filter(Boolean).join(" · ") : undefined}
                  modelDescriptors={modelDescriptors}
                  host={host}
                  effModel={effModel}
                  onModelChange={handleModelChange}
                  isModelDownloaded={isModelDownloaded}
                  modelDownloads={modelDownloads}
                  effLang={effLang}
                  onLanguageChange={handleLanguageChange}
                  effDevice={effDevice}
                  onDeviceChange={handleDeviceChange}
                  deviceOptions={deviceOptions}
                />

                <AutoTranscriptionControl settings={settings} />

                {/* ── 2. Library — the primary working surface ─────────────────── */}
                {selectedVisible.length > 0 && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted">
                    {singleInput && (
                      <AudioTrackPicker
                        key={singleInput}
                        input={singleInput}
                        track={audioTrack?.input === singleInput ? audioTrack.index : undefined}
                        onChange={(index) =>
                          setAudioTrack(index === undefined ? undefined : { input: singleInput, index })
                        }
                      />
                    )}
                  </div>
                )}
                <LibraryPicker
                  libraryQuery={libraryQuery}
                  onLibraryQueryChange={setLibraryQuery}
                  hideWithSubtitles={hideWithSubtitles}
                  onHideWithSubtitlesChange={setHideWithSubtitles}
                  sortBy={sortBy}
                  onSortByChange={handleSortByChange}
                  sortDir={sortDir}
                  onToggleSortDir={toggleSortDir}
                  onSelectAll={selectAll}
                  running={running}
                  mediaDir={mediaDir}
                  visibleFiles={scopedFiles}
                  videoFiles={videoFiles}
                  isFiltered={isFiltered}
                  isScanFetching={scanQuery.isFetching}
                  isScanLoading={scanQuery.isLoading}
                  onRefreshScan={scanQuery.refetch}
                  selectedVisibleCount={selectedVisible.length}
                  onClearSelection={() => setSelected(new Set())}
                  onTranscribeSelected={transcribeSelected}
                  downloadsActive={downloadsActive}
                  progress={progress}
                  onCancelBatch={cancelBatch}
                  filterActive={filterActive}
                  tree={tree}
                  selected={selected}
                  toggleFile={toggle}
                  toggleFolder={toggleFolder}
                  fileProgress={fileProgress}
                  activePath={activePath}
                  expansion={expansion}
                  drill={drill}
                />
              </>
            )}
          </LoadRegion>

          <TranscriptionProcessingPanel work={work} />

          {/* Readiness + Model Manager live in Settings → Speech to Text; the Whisper
          page focuses on picking files and transcribing. */}
          <LoadRegion
            state={historyLoad}
            label={t("transcriptionHistory.title")}
            skeleton={<HistorySkeleton />}
            loadFailed={(message) => t("transcriptionHistory.loadFailed", { message })}
            refreshFailed={(message) => t("transcriptionHistory.refreshFailed", { message })}
            onRetry={() => historyQuery.refetch()}
            className="rounded-md border border-border bg-surface-raised"
            errorClassName="p-4"
          >
            <TranscriptionHistoryPanel
              attempts={attempts}
              transcribingPath={retryingPath ?? activePath}
              isRetryPending={retryingPath !== null}
              isTranscribePending={running}
              onRetry={onRetry}
              onClear={onClearHistory}
              onRemove={onRemoveAttempt}
              onRetryAllFailed={onRetryAllFailed}
              isClearPending={clearHistoryMutation.isPending}
              removingId={removingId}
            />
          </LoadRegion>
        </div>
      </div>
    </div>
  );
}

const SKELETON_BLOCK = "animate-pulse rounded-sm bg-surface-highlight motion-reduce:animate-none";

function RunOptionsSkeleton() {
  return (
    <div className="space-y-4 rounded-md border border-border bg-surface p-4" aria-hidden="true">
      <div className="space-y-2">
        <div className={`h-4 w-32 ${SKELETON_BLOCK}`} />
        <div className={`h-3 w-2/3 ${SKELETON_BLOCK}`} />
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="space-y-2">
            <div className={`h-3 w-16 ${SKELETON_BLOCK}`} />
            <div className={`h-10 ${SKELETON_BLOCK}`} />
          </div>
        ))}
      </div>
    </div>
  );
}

function HistorySkeleton() {
  return (
    <div className="space-y-3 p-4" aria-hidden="true">
      <div className="space-y-2">
        <div className={`h-4 w-40 ${SKELETON_BLOCK}`} />
        <div className={`h-3 w-56 ${SKELETON_BLOCK}`} />
      </div>
      {[0, 1].map((i) => (
        <div key={i} className={`h-14 ${SKELETON_BLOCK}`} />
      ))}
    </div>
  );
}
