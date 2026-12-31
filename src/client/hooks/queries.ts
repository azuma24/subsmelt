import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import * as api from "../api";
import type { TranscriptionProvider } from "../../shared/transcription";
import { withPreviewCounts } from "./preview-counts";
import { useSseConnected, useSsePollInterval } from "./sse";
import type {
  JobPreview,
  JobsResponse,
  LlmStatus,
  LogEntry,
  LogSummary,
  LogSummaryRange,
  QueueStatus,
  Task,
  TranscriptionHealth,
  TranscriptionHistoryEntry,
  UsageRange,
  UsageReport,
} from "../types";

export type { JobsResponse };

export const WATCHER_STATUS_QUERY_KEY = ["watcher-status"] as const;

export function useWatcherStatusQuery() {
  return useQuery({
    queryKey: WATCHER_STATUS_QUERY_KEY,
    queryFn: ({ signal }) => api.getWatcherStatus({ signal }),
    refetchInterval: useSsePollInterval(10_000, 60_000),
  });
}

export const SCAN_HOLD_QUERY_KEY = ["scan-hold"] as const;

export function useScanHoldQuery() {
  return useQuery({
    queryKey: SCAN_HOLD_QUERY_KEY,
    queryFn: ({ signal }) => api.getScanHold({ signal }),
    refetchInterval: useSsePollInterval(30_000, 300_000),
  });
}

export const FOLDER_SETTINGS_QUERY_KEY = ["folder-settings"] as const;

export function useFolderSettingsQuery() {
  return useQuery({
    queryKey: FOLDER_SETTINGS_QUERY_KEY,
    queryFn: ({ signal }) => api.getFolderSettings({ signal }),
    staleTime: 30_000,
  });
}

export function useSettingsQuery() {
  return useQuery({ queryKey: ["settings"], queryFn: ({ signal }) => api.getSettings({ signal }), staleTime: 30_000 });
}

export function useTasksQuery() {
  return useQuery<Task[]>({
    queryKey: ["tasks"],
    queryFn: ({ signal }) => api.getTasks({ signal }),
    staleTime: 10_000,
  });
}

/** Every video and subtitle under the media root with per-task status: the
 *  non-mutating scan preview. Library and Transcribe share this cache. */
export const LIBRARY_QUERY_KEY = ["library"] as const;

export function useLibraryQuery(enabled = true) {
  return useQuery({
    queryKey: LIBRARY_QUERY_KEY,
    queryFn: ({ signal }) => api.previewScan({ signal }),
    enabled,
    staleTime: 30_000,
  });
}

/** The media folders with their counts. Under the library key, so every
 *  library refresh (a scan, a finished queue, a new transcript) refreshes it too. */
export function useFolderTreeQuery(enabled = true) {
  return useQuery({
    queryKey: [...LIBRARY_QUERY_KEY, "folder-tree"],
    queryFn: ({ signal }) => api.getFolderTree({ signal }),
    enabled,
    staleTime: 30_000,
  });
}

export function useJobsQuery() {
  return useQuery({
    queryKey: ["jobs"],
    queryFn: ({ signal }) => api.getJobs({ signal }),
    // SSE patches and invalidates ["jobs"] as events arrive (see sse.ts), so
    // while the stream is open this is a two-minute safety net; without it
    // the list polls every 30 s.
    refetchInterval: useSsePollInterval(30_000, 120_000),
  });
}

export interface LogListParams {
  level?: string;
  category?: string;
  jobId?: number | null;
  from?: string;
  to?: string;
  pattern?: string;
}

export function useLogsQuery({ level, category, jobId, from, to, pattern }: LogListParams) {
  return useQuery<LogEntry[]>({
    queryKey: ["logs", level, category, jobId ?? null, from ?? null, to ?? null, pattern ?? null],
    queryFn: ({ signal }) =>
      api.getLogs(
        {
          level: level || undefined,
          category: category || undefined,
          jobId: typeof jobId === "number" ? jobId : undefined,
          from,
          to,
          pattern,
          limit: 300,
        },
        { signal },
      ),
    // Logs are written (warn/error) WITHOUT a lifecycle SSE event during long
    // jobs, so this timer is the only way fresh diagnostics appear while tailing.
    // Keep it short (relaxed 3s → 8s, not 30s) so users don't miss warnings.
    refetchInterval: 8_000,
    // A filter change keeps the current list on screen until the new one arrives.
    placeholderData: keepPreviousData,
  });
}

/** The Logs page charts. Shares the ["logs"] key so clearing or SSE refreshes it with the list. */
export function useLogSummaryQuery(range: LogSummaryRange) {
  return useQuery<LogSummary>({
    queryKey: ["logs", "summary", range],
    queryFn: ({ signal }) => api.getLogSummary(range, { signal }),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
}

export function useQueueStatusQuery() {
  return useQuery<QueueStatus>({
    queryKey: ["queue-status"],
    queryFn: ({ signal }) => api.getQueueStatus({ signal }),
    // SSE invalidates ["queue-status"] on every job progress and lifecycle
    // event, so while the stream is open this is a two-minute safety net.
    refetchInterval: useSsePollInterval(30_000, 120_000),
  });
}

export const LLM_STATUS_QUERY_KEY = ["llm-status"] as const;

/** Which LLM connection is busy or offline, for the sidebar status line. SSE
 *  job lifecycle events refetch it; the interval catches hosts going down. */
export function useLlmStatusQuery() {
  return useQuery<LlmStatus>({
    queryKey: LLM_STATUS_QUERY_KEY,
    queryFn: ({ signal }) => api.getLlmStatus({ signal }),
    // Job events refetch it; the interval is what notices a host going down,
    // so it keeps polling, just less often while the stream is open.
    refetchInterval: useSsePollInterval(30_000, 60_000),
  });
}

/** Tail of the Whisper backend's own log file. Only polled while the Logs page
 *  is actually showing that source — it is a cross-host fetch, not local data. */
export function useTranscriptionLogsQuery(enabled: boolean, follow: boolean) {
  return useQuery<api.TranscriptionLogs>({
    queryKey: ["transcription-logs"],
    queryFn: ({ signal }) => api.getTranscriptionLogs(500, { signal }),
    enabled,
    refetchInterval: enabled && follow ? 5_000 : false,
  });
}

export function useTranscriptionHealthQuery(enabled = true, provider?: TranscriptionProvider, endpoint?: string) {
  return useQuery<TranscriptionHealth>({
    queryKey: provider ? ["transcription-health", provider, endpoint] : ["transcription-health"],
    queryFn: async ({ signal }) => {
      const result = await api.getTranscriptionHealth({ signal }, provider);
      // The server probes its saved URL, which another client may have edited.
      // Do not cache its model or status under the old server's query key.
      if (endpoint !== undefined && (result.backendUrl ?? "") !== endpoint.trim().replace(/\/+$/, "")) {
        return {
          ok: false,
          endpointReachable: false,
          reason: "endpoint-changed",
          message: "The backend URL changed. Reload Settings and test the connection again.",
        };
      }
      return result;
    },
    ...(provider && { gcTime: 0, retry: false }),
    enabled,
    refetchInterval: enabled ? 15_000 : false,
  });
}

const ACTIVE_WORK_POLL_MS = 1_500;
const IDLE_WORK_POLL_MS = 60_000;

/**
 * transcription:work events announce new work and status changes, but report
 * progress only every few seconds, so progress bars poll while work is active.
 */
export function transcriptionWorkPollMs(items: ReadonlyArray<{ status: string }> | undefined, sseConnected: boolean) {
  const active = items?.some((item) => item.status === "queued" || item.status === "running") ?? false;
  return sseConnected && !active ? IDLE_WORK_POLL_MS : ACTIVE_WORK_POLL_MS;
}

export function useTranscriptionWorkQuery() {
  const sseConnected = useSseConnected();
  return useQuery({
    queryKey: ["transcription-work"],
    queryFn: ({ signal }) => api.listTranscriptionWork({ signal }),
    refetchInterval: (query) => transcriptionWorkPollMs(query.state.data?.items, sseConnected),
  });
}

export function useTranscriptionHistoryQuery(enabled = true, limit = 10) {
  return useQuery<{ attempts: TranscriptionHistoryEntry[] }>({
    queryKey: ["transcription-history", limit],
    queryFn: ({ signal }) => api.getTranscriptionHistory(limit, { signal }),
    enabled,
    refetchInterval: enabled ? 10_000 : false,
  });
}

/** Reads a job's preview, and has the jobs list count the job as the preview found it. */
function usePreviewFetch(jobId: number | null) {
  const queryClient = useQueryClient();
  return async ({ signal }: { signal: AbortSignal }): Promise<JobPreview> => {
    const id = jobId as number;
    const preview = await api.getJobPreview(id, { signal });
    queryClient.setQueryData<JobsResponse>(["jobs"], (list) => withPreviewCounts(list, id, preview));
    return preview;
  };
}

export function useJobPreview(jobId: number | null) {
  return useQuery<JobPreview>({
    queryKey: ["job-preview", jobId],
    queryFn: usePreviewFetch(jobId),
    enabled: jobId !== null,
    // Refresh live lines and estimates between stage changes, and pick up external edits.
    refetchInterval: jobId !== null ? 4_000 : false,
  });
}

export function useFinishedJobPreview(jobId: number) {
  return useQuery<JobPreview>({
    queryKey: ["job-preview", jobId],
    queryFn: usePreviewFetch(jobId),
  });
}

/** What the transcript cleanup changed in the job's source, judged against the file now. */
export function useTranscriptCleanupQuery(jobId: number) {
  return useQuery({
    queryKey: ["transcript-cleanup", jobId],
    queryFn: ({ signal }) => api.getTranscriptCleanup(jobId, { signal }),
  });
}

export function useYoutubePlaylistsQuery(enabled = true) {
  return useQuery({
    enabled,
    queryKey: ["youtube", "playlists"],
    queryFn: ({ signal }) => api.getYoutubePlaylists({ signal }),
    // SSE youtube:playlist refreshes this; the timer keeps "checked 6 min ago" honest.
    refetchInterval: useSsePollInterval(60_000, 180_000),
  });
}

/** The move of playlists into Channel/Playlist folders; the youtube:placement event refreshes it. */
export function useYoutubePlacementQuery() {
  return useQuery({
    queryKey: ["youtube", "placement"],
    queryFn: ({ signal }) => api.getYoutubePlacement({ signal }),
  });
}

/** A stopped folder move as the disk shows it now; any change to the playlist reads it again. */
export function useYoutubeFolderMoveQuery(playlistId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["youtube", "folder-move", playlistId],
    queryFn: ({ signal }) => api.getYoutubeFolderMove(playlistId, { signal }),
    enabled,
    retry: false,
  });
}

export function useYoutubeVideosQuery(playlistId: string | null) {
  return useQuery({
    queryKey: ["youtube", "videos", playlistId],
    queryFn: ({ signal }) => api.getYoutubeVideos(playlistId as string, { signal }),
    enabled: Boolean(playlistId),
  });
}

export function useYoutubeNotesQuery(params: api.YoutubeNotesParams, enabled = true) {
  return useQuery({
    queryKey: [
      "youtube",
      "notes",
      params.query ?? "",
      params.playlistId ?? "",
      params.state ?? "all",
      params.limit ?? 30,
      params.offset ?? 0,
    ],
    queryFn: ({ signal }) => api.getYoutubeNotes(params, { signal }),
    enabled,
  });
}

export function useYoutubeNoteQuery(videoId: string | null) {
  return useQuery({
    queryKey: ["youtube", "note", videoId],
    queryFn: ({ signal }) => api.getYoutubeNote(videoId as string, { signal }),
    enabled: Boolean(videoId),
  });
}

export function useYoutubeNotesSyncStateQuery() {
  return useQuery({
    queryKey: ["youtube", "sync-state"],
    queryFn: ({ signal }) => api.getYoutubeNotesSyncState({ signal }),
  });
}

export function useYoutubeSecondBrainQuery() {
  return useQuery({
    queryKey: ["youtube", "second-brain"],
    queryFn: ({ signal }) => api.getYoutubeSecondBrain({ signal }),
  });
}

export function useYoutubePipelineQuery() {
  return useQuery({
    queryKey: ["youtube", "pipeline"],
    queryFn: ({ signal }) => api.getYoutubePipeline({ signal }),
    // Job lifecycle events invalidate it too (see sse.ts), so the timer only
    // has to catch the GPU hold lifting; it polls slowly while the stream is open.
    refetchInterval: useSsePollInterval(10_000, 60_000),
  });
}

export function useYoutubeStatusQuery() {
  return useQuery({
    queryKey: ["youtube", "status"],
    queryFn: ({ signal }) => api.getYoutubeStatus({ signal }),
    staleTime: 5_000,
  });
}

export function useWhisperModelsQuery(enabled = true) {
  return useQuery({
    queryKey: ["whisper-models"],
    queryFn: ({ signal }) => api.listWhisperModels({ signal }),
    enabled,
    staleTime: 15_000,
  });
}

export function useUsageQuery(range: UsageRange) {
  return useQuery<UsageReport>({
    queryKey: ["usage", range],
    queryFn: ({ signal }) => api.getUsage(range, { signal }),
    // A range switch keeps the previous report on screen instead of blanking the charts.
    placeholderData: keepPreviousData,
    refetchInterval: useSsePollInterval(30_000, 120_000),
  });
}
