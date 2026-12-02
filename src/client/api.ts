import type { BenchmarkPreview } from "../shared/benchmark";
import type { WatcherStatus } from "../shared/watcher";
import type { FolderSettingsEntry, FolderSettingsInput } from "../shared/folder-settings";
import type { ScanHold } from "../shared/scan-hold";
import type { BatchState, FolderTranslationPreview, FolderTranslationRequest } from "../shared/translation-batches";
import type { ApplyReport, CorrectionRule, ScanReport } from "../shared/corrections";
import type {
  UsageCleared,
  UsageRange,
  UsageReport,
  FolderNode,
  JobPreview,
  JobsResponse,
  LlmStatus,
  LogEntry,
  LogSummary,
  LogSummaryRange,
  QueueStatus,
  ScanResult,
  Task,
  TranscribeRequest,
  TranscriptionHealth,
  TranscriptionHistoryEntry,
  TranscriptionPreflightResponse,
  WhisperModel,
  WhisperModelDeleteResult,
  WhisperModelDownloadOperation,
  WhisperModelDownloadResult,
  YoutubePlaylist,
  YoutubePlaylistFields,
  YoutubePreview,
  YoutubeNotesFolder,
  YoutubePipeline,
  YoutubeStatus,
  YoutubeBackfill,
  YoutubeVideo,
  YoutubeVideoAction,
} from "./types";

const BASE = "/api";

type JsonErrorBody = { error?: unknown; message?: unknown; code?: unknown };

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function fetchJSON<T = unknown>(url: string, opts: RequestInit = {}): Promise<T> {
  const headers = new Headers(opts.headers);
  if (opts.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(`${BASE}${url}`, {
    ...opts,
    headers,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as JsonErrorBody;
    const message =
      typeof body.error === "string"
        ? body.error
        : typeof body.message === "string"
          ? body.message
          : `HTTP ${res.status}`;
    throw new ApiError(message, res.status, url, typeof body.code === "string" ? body.code : undefined);
  }
  return res.json() as Promise<T>;
}

// Request options threaded through query hooks. Carries React Query's
// AbortSignal so in-flight requests can be cancelled on unmount/refetch.
type FetchOpts = { signal?: AbortSignal };

// Settings
export const getSettings = (opts?: FetchOpts) => fetchJSON<Record<string, unknown>>("/settings", opts);
/** `rejected` lists keys the server would not write (env-pinned or unknown). */
export const saveSettings = (settings: Record<string, unknown>, opts?: FetchOpts) =>
  fetchJSON<{ ok: boolean; rejected?: string[] }>("/settings", {
    ...opts,
    method: "POST",
    body: JSON.stringify(settings),
  });
// Overwrites a config.json the server could not parse with the settings it runs on now.
export const replaceBrokenConfig = () =>
  fetchJSON<{ ok: boolean }>("/settings/replace-broken-config", { method: "POST" });

// Tasks
export const getTasks = (opts?: FetchOpts) => fetchJSON<Task[]>("/tasks", opts);
export const createTask = (payload: Partial<Task>) =>
  fetchJSON<Task>("/tasks", { method: "POST", body: JSON.stringify(payload) });
export const updateTask = (id: number, payload: Partial<Task>) =>
  fetchJSON<Task>(`/tasks/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
export const deleteTask = (id: number) => fetchJSON(`/tasks/${id}`, { method: "DELETE" });

// Scanner
export const scanFolder = () => fetchJSON<ScanResult>("/scan", { method: "POST" });
export const previewScan = (opts?: FetchOpts) => fetchJSON<ScanResult>("/scan/preview", opts);
export const getScanHold = (opts?: FetchOpts) => fetchJSON<ScanHold>("/scan/hold", opts);
export const startHeldScan = (folders?: (string | null)[]) =>
  fetchJSON<ScanResult>("/scan/hold/start", { method: "POST", body: JSON.stringify({ folders }) });
export const dismissScanHold = (folders?: (string | null)[]) =>
  fetchJSON<ScanHold>("/scan/hold/dismiss", { method: "POST", body: JSON.stringify({ folders }) });

export const getFolderSettings = (opts?: FetchOpts) =>
  fetchJSON<{ folders: FolderSettingsEntry[] }>("/folder-settings", opts);
export const saveFolderSettings = (settings: FolderSettingsInput) =>
  fetchJSON<{ folders: FolderSettingsEntry[] }>("/folder-settings", { method: "PUT", body: JSON.stringify(settings) });
export const removeFolderSettings = (folder: string) =>
  fetchJSON<{ folders: FolderSettingsEntry[] }>(`/folder-settings?${new URLSearchParams({ path: folder })}`, {
    method: "DELETE",
  });
export const getFolderTree = (opts?: FetchOpts) => fetchJSON<{ root: FolderNode }>("/folders/tree", opts);

// Jobs
export const getJobs = (opts?: FetchOpts) => fetchJSON<JobsResponse>("/jobs", opts);
export const retryJob = (id: number) => fetchJSON(`/jobs/${id}/retry`, { method: "POST" });
export const forceJob = (id: number) => fetchJSON(`/jobs/${id}/force`, { method: "POST" });
export const cancelJob = (id: number) => fetchJSON(`/jobs/${id}/cancel`, { method: "POST" });
export type TranslateFileRequest = { srtPath: string } & (
  | { taskId: number }
  | { langCode: string; targetLang: string }
);
export const translateFile = (payload: TranslateFileRequest) =>
  fetchJSON<{ ok: boolean; jobId: number; taskId: number; created: boolean }>("/jobs/translate-file", {
    method: "POST",
    body: JSON.stringify(payload),
  });
export const previewFolderTranslation = (request: FolderTranslationRequest, opts?: FetchOpts) =>
  fetchJSON<FolderTranslationPreview>("/translation-batches/preview", {
    ...opts,
    method: "POST",
    body: JSON.stringify(request),
  });
export const queueFolderTranslation = (request: FolderTranslationRequest) =>
  fetchJSON<{ ok: boolean; batchId: number; queued: number; taskId: number }>("/translation-batches", {
    method: "POST",
    body: JSON.stringify(request),
  });
export const changeBatch = ({ id, action }: { id: number; action: "pause" | "resume" | "cancel" }) =>
  fetchJSON<{ ok: boolean; state: BatchState }>(`/translation-batches/${id}/${action}`, { method: "POST" });
export const retryJobsApi = (ids: number[]) =>
  fetchJSON<{ ok: boolean; updated: number }>("/jobs/retry-selected", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
export const forceJobsApi = (ids: number[]) =>
  fetchJSON<{ ok: boolean; updated: number }>("/jobs/force-selected", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
// Subtitle corrections on files already in the library
export const scanCorrections = (body: { rules: CorrectionRule[]; folders?: string[]; files?: string[] }) =>
  fetchJSON<ScanReport>("/corrections/scan", { method: "POST", body: JSON.stringify(body) });
export const applyCorrections = (body: { rules: CorrectionRule[]; files: string[]; retranslate: boolean }) =>
  fetchJSON<ApplyReport>("/corrections/apply", { method: "POST", body: JSON.stringify(body) });
export const deleteJobApi = (id: number) => fetchJSON(`/jobs/${id}`, { method: "DELETE" });
export const deleteJobsApi = (ids: number[]) =>
  fetchJSON<{ ok: boolean; deleted: number }>("/jobs/delete-selected", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
/** Clears finished jobs: all of them, or only those among `ids` (one Library folder's). */
export const clearJobs = (ids?: number[]) =>
  fetchJSON("/jobs/clear", { method: "POST", ...(ids ? { body: JSON.stringify({ ids }) } : {}) });
/** Moves the pending jobs among `ids` to the front of the queue, the first id first. */
export const runJobsNext = (ids: number[]) =>
  fetchJSON<{ ok: boolean; moved: number; ignored: number }>("/jobs/run-next", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
export const moveJobBack = (id: number) => fetchJSON(`/jobs/${id}/unpin`, { method: "POST" });
export const getJobPreview = (id: number, opts?: FetchOpts) => fetchJSON<JobPreview>(`/jobs/${id}/preview`, opts);

// Manual cue edits — saves edited translated lines to the OUTPUT file.
export interface CueEditInput {
  index: number;
  text: string;
}
export const saveJobCues = (id: number, edits: CueEditInput[], opts?: FetchOpts) =>
  fetchJSON<{ ok: boolean; updated: number }>(`/jobs/${id}/cues`, {
    ...opts,
    method: "PUT",
    body: JSON.stringify({ edits }),
  });
// URL for an <a href download> that streams the translated output file.
export const jobDownloadUrl = (id: number) => `${BASE}/jobs/${id}/download`;
export const getBilingualJobDownload = async (id: number) => {
  const url = `${jobDownloadUrl(id)}?format=bilingual`;
  const response = await fetch(url);
  if (!response.ok) throw new ApiError("Bilingual export unavailable", response.status, url);
  const name = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? "bilingual.srt";
  return { blob: await response.blob(), name };
};

// Queue
export const startQueue = (ids?: number[]) =>
  fetchJSON("/queue/start", {
    method: "POST",
    body: JSON.stringify(ids && ids.length > 0 ? { ids } : {}),
  });
export const stopQueue = () => fetchJSON("/queue/stop", { method: "POST" });
export const getQueueStatus = (opts?: FetchOpts) => fetchJSON<QueueStatus>("/queue/status", opts);

// Watcher
export const getWatcherStatus = (opts?: FetchOpts) => fetchJSON<WatcherStatus>("/watcher/status", opts);
export const setWatcherEnabled = (enabled: boolean) =>
  fetchJSON<WatcherStatus>(`/watcher/${enabled ? "start" : "stop"}`, { method: "POST" });

// Logs
export const getLogs = (
  params?: {
    level?: string;
    category?: string;
    jobId?: number;
    from?: string;
    to?: string;
    pattern?: string;
    limit?: number;
    offset?: number;
  },
  opts?: FetchOpts,
) => {
  const q = new URLSearchParams();
  if (params?.level) q.set("level", params.level);
  if (params?.category) q.set("category", params.category);
  if (typeof params?.jobId === "number") q.set("job_id", String(params.jobId));
  if (params?.from) q.set("from", params.from);
  if (params?.to) q.set("to", params.to);
  if (params?.pattern) q.set("pattern", params.pattern);
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.offset) q.set("offset", String(params.offset));
  return fetchJSON<LogEntry[]>(`/logs?${q.toString()}`, opts);
};
export const clearLogsApi = () => fetchJSON("/logs", { method: "DELETE" });
export const getLogSummary = (range: LogSummaryRange, opts?: FetchOpts) =>
  fetchJSON<LogSummary>(`/logs/summary?range=${range}`, opts);

export const getUsage = (range: UsageRange, opts?: FetchOpts) => fetchJSON<UsageReport>(`/usage?range=${range}`, opts);
export const deleteUsage = () => fetchJSON<UsageCleared>("/usage", { method: "DELETE" });

// Connection test — no payload tests the active connection; a payload tests
// the supplied (possibly unsaved) connection fields. `connectionId` names a
// saved connection so the server can fall back to its stored key.
export interface ConnectionRequest {
  provider?: string;
  connectionId?: string;
  apiKey?: string;
  model?: string;
  endpoint?: string;
  cutOffRetryEffort?: string;
  temperature?: number;
}

export const testConnection = (payload?: ConnectionRequest) =>
  fetchJSON<{ ok: boolean; message: string }>("/test-connection", {
    method: "POST",
    body: JSON.stringify(payload ?? {}),
  });

/** The limit the connection's server reports and the steps a benchmark would run. */
export const previewBenchmark = (payload: ConnectionRequest, opts: { signal?: AbortSignal } = {}) =>
  fetchJSON<BenchmarkPreview>("/connections/benchmark/limit", {
    method: "POST",
    body: JSON.stringify(payload),
    signal: opts.signal,
  });

/** Starts a benchmark; its progress arrives as `connection:benchmark` SSE events tagged with `runId`. */
export const startBenchmark = (payload: ConnectionRequest & { runId: string }) =>
  fetchJSON<{ runId: string }>("/connections/benchmark", { method: "POST", body: JSON.stringify(payload) });

export const cancelBenchmark = () => fetchJSON<{ cancelled: boolean }>("/connections/benchmark", { method: "DELETE" });

export const getLlmStatus = (opts?: FetchOpts) => fetchJSON<LlmStatus>("/llm/status", opts);

// Outbound notification webhook test — sends a sample notification using the
// currently-saved settings and reports whether the webhook accepted it.
export const testNotification = () =>
  fetchJSON<{ ok: boolean; error?: string }>("/notify/test", {
    method: "POST",
  });

// Subtitle format converter
export type ConvertTargetFormat = "srt" | "vtt" | "ass" | "ssa";
export interface ConvertRequest {
  files: {
    name: string;
    content: string;
    sourceLang?: string;
    skip?: boolean;
  }[];
  targetFormat: ConvertTargetFormat;
  translate?: boolean;
  sourceLang?: string;
  /** Rich language name for the LLM prompt (e.g. "Traditional Chinese (Taiwan)"). */
  targetLang?: string;
  /** Canonical BCP-47 code for output filenames (e.g. "zh-TW"). */
  targetCode?: string;
}

export interface ConvertBatch {
  id: string;
  status: "pending" | "waiting" | "running" | "done";
  createdAt: number;
  finishedAt?: number;
  files: { name: string; status: "pending" | "working" | "done" | "error"; outputName?: string; error?: string }[];
}
export const listConvertBatches = () => fetchJSON<{ batches: ConvertBatch[] }>("/convert/batches");
export const createConvertBatch = (body: ConvertRequest) =>
  fetchJSON<{ id: string }>("/convert/batches", { method: "POST", body: JSON.stringify(body) });
export const getConvertBatch = (id: string) => fetchJSON<ConvertBatch>(`/convert/batches/${encodeURIComponent(id)}`);
export const getConvertBatchFile = async (id: string, index: number) => {
  const response = await fetch(`/api/convert/batches/${encodeURIComponent(id)}/files/${index}`);
  if (!response.ok) throw new ApiError("Output unavailable", response.status, response.url);
  return response.text();
};

// Speech-to-text
export interface TranscriptionWork {
  id: string;
  batchId: string;
  kind: "file" | "url";
  input: string;
  request?: Record<string, unknown>;
  status: "queued" | "running" | "needs_review" | "succeeded" | "failed" | "cancelled";
  progress: number;
  error?: string;
  outputPath?: string;
  outputFormat?: string;
  content?: string;
  segments?: number;
  createdAt: string;
  updatedAt?: string;
  plan?: {
    profile?: { id: string; name: string; folder: string };
    effective: { model: string; language: string; output_format: string; device: string; compute_type: string };
    origins: { folderDefaults: boolean; runOverrides: string[]; environment: string[] };
    targets?: { id: number; label: string }[];
    review: boolean;
    exportNote: boolean;
    transport?: { mode: "shared" | "upload"; audioOnlyUpload: boolean };
    blockers?: string[];
  };
  translationIssues?: string[];
  noteReady?: boolean;
  timingsMs?: Record<string, number>;
  checkpointHit?: boolean;
  uploadedBytes?: number;
  audioOnlyUploaded?: boolean;
}
export const queueTranscriptionWork = (
  inputs: Array<{ kind: "file" | "url"; input: string; request: Record<string, unknown> }>,
) =>
  fetchJSON<{ items: TranscriptionWork[] }>("/transcribe/work", { method: "POST", body: JSON.stringify({ inputs }) });
export const listTranscriptionWork = (opts?: FetchOpts) =>
  fetchJSON<{ items: TranscriptionWork[] }>("/transcribe/work", opts);
export const planTranscriptionWork = (
  inputs: Array<{ kind: "file" | "url"; input: string; request: Record<string, unknown> }>,
) =>
  fetchJSON<{ plans: Array<NonNullable<TranscriptionWork["plan"]>> }>("/transcribe/work/plan", {
    method: "POST",
    body: JSON.stringify({ inputs }),
  });
export const getTranscriptionWork = (id: string) =>
  fetchJSON<TranscriptionWork>(`/transcribe/work/${encodeURIComponent(id)}`);
export const cancelTranscriptionWork = (id: string) =>
  fetchJSON<{ ok: boolean }>(`/transcribe/work/${encodeURIComponent(id)}/cancel`, { method: "POST" });
export const getTranscriptionReview = (id: string, opts?: FetchOpts) =>
  fetchJSON<{
    content: string;
    ext: string;
    revision: string;
    issues: import("../shared/subtitle-quality").SubtitleQualityIssue[];
  }>(`/transcribe/work/${encodeURIComponent(id)}/review`, opts);
export type ReviewOperation =
  | { kind: "offset"; milliseconds: number }
  | { kind: "frameRate"; from: number; to: number }
  | { kind: "balance"; width: number };
export const previewTranscriptionReview = (
  id: string,
  body: { revision: string; content?: string; operations: ReviewOperation[] },
) =>
  fetchJSON<{
    content: string;
    issues: import("../shared/subtitle-quality").SubtitleQualityIssue[];
  }>(`/transcribe/work/${encodeURIComponent(id)}/review/preview`, { method: "POST", body: JSON.stringify(body) });
export const approveTranscriptionReview = (
  id: string,
  body: { revision: string; content?: string; targetIds: number[] },
) =>
  fetchJSON<TranscriptionWork>(`/transcribe/work/${encodeURIComponent(id)}/review`, {
    method: "POST",
    body: JSON.stringify(body),
  });
export const transcriptionWorkDownloadUrl = (id: string, note = false) =>
  `${BASE}/transcribe/work/${encodeURIComponent(id)}/download${note ? "?format=note" : ""}`;
export const getTranscriptionHealth = (opts?: FetchOpts) => fetchJSON<TranscriptionHealth>("/transcribe/health", opts);
export interface TranscriptionLogs {
  ok: boolean;
  /** Resolved log path on the backend host, or null when logging is off. */
  file?: string | null;
  /** False when the backend never attached a file handler. */
  active?: boolean;
  /** Why logging is off, or why the tail could not be read. */
  error?: string | null;
  /** True when the file was longer than the tail window. */
  truncated?: boolean;
  reason?: string;
  message?: string;
  lines: string[];
}
export const getTranscriptionLogs = (lines = 200, opts?: FetchOpts) =>
  fetchJSON<TranscriptionLogs>(`/transcription/logs?lines=${lines}`, opts);
export const preflightTranscription = (payload: TranscribeRequest) =>
  fetchJSON<TranscriptionPreflightResponse>("/transcribe/preflight", {
    method: "POST",
    body: JSON.stringify(payload),
  });
export const getTranscriptionHistory = (limit = 10, opts?: FetchOpts) =>
  fetchJSON<{ attempts: TranscriptionHistoryEntry[] }>(`/transcribe/history?limit=${limit}`, opts);
export const clearTranscriptionHistory = () =>
  fetchJSON<{ ok: boolean; removed: number }>("/transcribe/history", {
    method: "DELETE",
  });
export const deleteTranscriptionAttempt = (id: string) =>
  fetchJSON<{ ok: boolean; removed: number }>(`/transcribe/history/${encodeURIComponent(id)}`, { method: "DELETE" });

// Whisper Model Manager — proxied through the SubSmelt server to the configured
// whisper backend. Download progress arrives via the "model:download" SSE event
// (matched by model id); these calls only kick off / await the terminal result.
export const listWhisperModels = (opts?: FetchOpts) => fetchJSON<{ models: WhisperModel[] }>("/whisper/models", opts);
export const downloadWhisperModel = (model: string) =>
  fetchJSON<WhisperModelDownloadResult>("/whisper/models/download", {
    method: "POST",
    body: JSON.stringify({ model }),
  });
export const cancelWhisperModelDownload = (operationId: string) =>
  fetchJSON<WhisperModelDownloadOperation>(`/whisper/models/download/${encodeURIComponent(operationId)}/cancel`, {
    method: "POST",
  });
export const isWhisperModelDownloadCancelled = (error: unknown) =>
  error instanceof ApiError && error.code === "model_download_cancelled";
export const deleteWhisperModel = (model: string) =>
  fetchJSON<WhisperModelDeleteResult>(`/whisper/models/${encodeURIComponent(model)}`, { method: "DELETE" });

// YouTube
export const getYoutubeStatus = (opts?: FetchOpts) => fetchJSON<YoutubeStatus>("/youtube/status", opts);
export const getYoutubeNotesFolder = (path: string, opts?: FetchOpts) =>
  fetchJSON<YoutubeNotesFolder>(`/youtube/notes-folder?path=${encodeURIComponent(path)}`, opts);
export interface YoutubeNote {
  videoId: string;
  title: string;
  channel: string | null;
  playlistId: string;
  playlistTitle: string;
  publishedAt: string | null;
  notePath: string | null;
  exportedAt: string | null;
  status: "saved" | "blocked";
  reason: string | null;
}
export interface YoutubeNotesResponse {
  notes: YoutubeNote[];
  total: number;
  health: { path: string; exists: boolean; writable: boolean; blocked: boolean };
  countsByPlaylist: Record<string, { saved: number; blocked: number }>;
}
export interface YoutubeNotesParams {
  query?: string;
  playlistId?: string;
  state?: "all" | "saved" | "blocked";
  limit?: number;
  offset?: number;
}
export const getYoutubeNotes = (params: YoutubeNotesParams, opts?: FetchOpts) => {
  const query = new URLSearchParams();
  if (params.query) query.set("query", params.query);
  if (params.playlistId) query.set("playlistId", params.playlistId);
  if (params.state) query.set("state", params.state);
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  if (params.offset !== undefined) query.set("offset", String(params.offset));
  return fetchJSON<YoutubeNotesResponse>(`/youtube/notes?${query}`, opts);
};
export const getYoutubeNote = (videoId: string, opts?: FetchOpts) =>
  fetchJSON<{ note: YoutubeNote; content: string }>(`/youtube/notes/${encodeURIComponent(videoId)}`, opts);
export const getYoutubePipeline = (opts?: FetchOpts) => fetchJSON<YoutubePipeline>("/youtube/pipeline", opts);
export const getYoutubePlaylists = (opts?: FetchOpts) =>
  fetchJSON<{ playlists: YoutubePlaylist[] }>("/youtube/playlists", opts);
export const getYoutubeVideos = (playlistId: string, opts?: FetchOpts) =>
  fetchJSON<{ videos: YoutubeVideo[] }>(`/youtube/playlists/${encodeURIComponent(playlistId)}/videos`, opts);
export const previewYoutubePlaylist = (url: string, kind: "playlist" | "channel") =>
  fetchJSON<YoutubePreview>("/youtube/playlists/preview", { method: "POST", body: JSON.stringify({ url, kind }) });
export const followYoutubePlaylist = (payload: YoutubePlaylistFields & { url: string; title: string }) =>
  fetchJSON<YoutubePlaylist>("/youtube/playlists", { method: "POST", body: JSON.stringify(payload) });
export const updateYoutubePlaylist = (playlistId: string, payload: Partial<YoutubePlaylistFields>) =>
  fetchJSON<YoutubePlaylist>(`/youtube/playlists/${encodeURIComponent(playlistId)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
export const changeYoutubeBackfill = (playlistId: string, backfill: YoutubeBackfill) =>
  fetchJSON<{ ok: true; kept: number; released: number; skipped: number }>(
    `/youtube/playlists/${encodeURIComponent(playlistId)}/backfill`,
    { method: "POST", body: JSON.stringify({ backfill }) },
  );
export const unfollowYoutubePlaylist = (playlistId: string) =>
  fetchJSON<{ ok: true }>(`/youtube/playlists/${encodeURIComponent(playlistId)}`, { method: "DELETE" });
export const syncYoutubePlaylist = (playlistId: string) =>
  fetchJSON<{ ok: true; title: string; total: number; added: number; removed: number; restored: number }>(
    `/youtube/playlists/${encodeURIComponent(playlistId)}/sync`,
    { method: "POST" },
  );
export const downloadYoutubeVideos = (playlistId: string, videoIds: string[]) =>
  fetchJSON<{ downloaded: number; refused: number }>(
    `/youtube/playlists/${encodeURIComponent(playlistId)}/videos/download`,
    { method: "POST", body: JSON.stringify({ videoIds }) },
  );
export const youtubeVideoAction = (videoId: string, action: YoutubeVideoAction) =>
  fetchJSON<YoutubeVideo>(`/youtube/videos/${encodeURIComponent(videoId)}/${action}`, { method: "POST" });
export const uploadYoutubeCookies = (content: string) =>
  fetchJSON<YoutubeStatus["cookies"]>("/youtube/cookies", { method: "PUT", body: JSON.stringify({ content }) });
export const removeYoutubeCookies = () => fetchJSON<YoutubeStatus["cookies"]>("/youtube/cookies", { method: "DELETE" });
export const testYoutubeApiKey = (key: string) =>
  fetchJSON<{ ok: true }>("/youtube/api-key/test", { method: "POST", body: JSON.stringify({ key }) });
export const updateYtdlp = () =>
  fetchJSON<{ path: string; version: string | null; output: string }>("/youtube/ytdlp/update", { method: "POST" });
