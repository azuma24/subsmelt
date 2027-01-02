import type {
  LemonadeDownload,
  LiveTranscriptionSegment,
  TranscribePostAction,
  TranscriptionProvider,
} from "../shared/transcription";
import type { PlaylistInput } from "../shared/youtube";
import type { BenchmarkPreview } from "../shared/benchmark";
import type { WatcherStatus } from "../shared/watcher";
import type { FolderSettingsEntry, FolderSettingsInput } from "../shared/folder-settings";
import type { ScanHold } from "../shared/scan-hold";
import type {
  EmbeddedSubtitleList,
  EmbeddedTrackPreview,
  ExtractionPreview,
  ExtractionRequest,
} from "../shared/embedded-subtitles";
import type { BatchState, FolderTranslationPreview, FolderTranslationRequest } from "../shared/translation-batches";
import type { ApplyReport, CorrectionRule, ScanReport } from "../shared/corrections";
import type {
  BulkQualityFixRequest,
  BulkQualityFixResult,
  QualityFixRequest,
  QualityFixResult,
  QualityKind,
} from "../shared/quality";
import type { ActiveReviewMode, ApplyAllResult } from "../shared/review";
import type { TranscribeAgainPlan, TranscribeAgainRequest, TranscriptOnDisk } from "../shared/transcribe-again";
import type { CleanupChanges, CleanupRestoreRequest, CleanupRestoreResult } from "../shared/transcript-cleanup";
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
  QueueStartOutcome,
  QueueStatus,
  ScanResult,
  Task,
  TranscriptionHealth,
  TranscriptionHistoryEntry,
  WhisperModel,
  WhisperModelDeleteResult,
  WhisperModelDownloadOperation,
  WhisperModelDownloadResult,
  YoutubeNotesSyncState,
  YoutubeSecondBrain,
  YoutubeChannelSummary,
  YoutubePlacementReport,
  YoutubePlaylist,
  YoutubePreview,
  YoutubePipeline,
  YoutubeRetryAllResult,
  YoutubeStatus,
  YoutubeBackfill,
  YoutubeVideo,
  YoutubeVideoAction,
  YoutubeFolderMoveFailure,
  YoutubeFolderMovePlan,
  YoutubeFolderMoveRecordFault,
  YoutubeFolderMoveRefusal,
  YoutubeFolderMoveReport,
} from "./types";
import { rebaseList } from "./lib/list-merge";

const BASE = "/api";

type JsonErrorBody = {
  error?: unknown;
  message?: unknown;
  code?: unknown;
  invalid?: unknown;
  current?: unknown;
  line?: unknown;
};

/** The fields a request was refused over, each with its reason. */
export type InvalidFields = Record<string, string>;

function invalidFieldsOf(value: unknown): InvalidFields | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** A list setting as the server held it at one revision. */
export interface ListSnapshot {
  value: string;
  revision: string;
}

function listSnapshotsOf(value: unknown): Record<string, ListSnapshot> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, ListSnapshot] =>
      typeof entry[1]?.value === "string" && typeof entry[1]?.revision === "string",
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string,
    public readonly code?: string,
    public readonly invalid?: InvalidFields,
    /** For a list save refused as stale: each such list as the server holds it now. */
    public readonly current?: Record<string, ListSnapshot>,
    /** For a cue edit refused: the line it was refused over. */
    public readonly line?: number,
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
    throw new ApiError(
      message,
      res.status,
      url,
      typeof body.code === "string" ? body.code : undefined,
      invalidFieldsOf(body.invalid),
      listSnapshotsOf(body.current),
      typeof body.line === "number" ? body.line : undefined,
    );
  }
  return res.json() as Promise<T>;
}

// Request options threaded through query hooks. Carries React Query's
// AbortSignal so in-flight requests can be cancelled on unmount/refetch.
type FetchOpts = { signal?: AbortSignal };

// Settings
export const getSettings = (opts?: FetchOpts) => fetchJSON<Record<string, unknown>>("/settings", opts);

/** Each list setting's revision, keyed by setting. */
export type ListRevisions = Record<string, string>;

/**
 * `rejected` lists keys the server would not write (unknown or owned by another
 * route); `revisions` is each list setting's revision after the save. A list in
 * `settings` needs the revision it was edited from in `baseRevisions`: without
 * it, or with an old one, the save is refused (see `changedElsewhereOf`).
 */
export const saveSettings = (settings: Record<string, unknown>, baseRevisions: ListRevisions = {}, opts?: FetchOpts) =>
  fetchJSON<{ ok: boolean; rejected?: string[]; revisions?: ListRevisions }>("/settings", {
    ...opts,
    method: "POST",
    body: JSON.stringify(
      Object.keys(baseRevisions).length > 0 ? { ...settings, _base_revisions: baseRevisions } : settings,
    ),
  });

/** The lists a save was refused over because they changed since its base, as the server holds them now. */
export const changedElsewhereOf = (error: unknown): Record<string, ListSnapshot> | null =>
  error instanceof ApiError && error.code === "changed_elsewhere" && error.current ? error.current : null;

/** The list setting `key` in a GET /api/settings result. */
export function listSnapshot(settings: Record<string, unknown> | undefined, key: string): ListSnapshot {
  const value = settings?.[key];
  const revisions = settings?._revisions as ListRevisions | undefined;
  return { value: typeof value === "string" ? value : "[]", revision: revisions?.[key] ?? "" };
}

/** A list save that could not be merged with what was changed elsewhere. */
export class ListChangedElsewhere extends Error {
  constructor(
    /** The list as the server holds it now. */
    public readonly current: ListSnapshot,
    /** The edit applied onto it, the edit winning where both changed the same thing. */
    public readonly merged: string,
  ) {
    super("Changed in another tab or by another device");
    this.name = "ListChangedElsewhere";
  }
}

/**
 * Saves the list setting `key`, edited from `base`. When the list changed
 * since, the edit is merged into it and sent once more; when the two cannot
 * merge, or it changed again meanwhile, ListChangedElsewhere is thrown and
 * nothing is written.
 */
export async function saveListSetting(key: string, value: string, base: ListSnapshot): Promise<void> {
  let current: ListSnapshot | undefined;
  try {
    await saveSettings({ [key]: value }, { [key]: base.revision });
    return;
  } catch (error) {
    current = changedElsewhereOf(error)?.[key];
    if (!current) throw error;
  }
  const rebased = rebaseList(base.value, value, current.value);
  if (!rebased.clean) throw new ListChangedElsewhere(current, rebased.value);
  try {
    await saveSettings({ [key]: rebased.value }, { [key]: current.revision });
  } catch (error) {
    const again = changedElsewhereOf(error)?.[key];
    if (again) throw new ListChangedElsewhere(again, rebased.value);
    throw error;
  }
}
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
  fetchJSON<{ ok: boolean; batchId: number | null; queued: number; extracting: number; taskId: number }>(
    "/translation-batches",
    {
      method: "POST",
      body: JSON.stringify(request),
    },
  );
// Subtitle tracks inside videos
const TRACKS = "/library/embedded-subtitles";
const EXTRACTIONS = "/library/extractions";
/** `fresh` reads the video again even when it looks unchanged. */
export const getEmbeddedSubtitles = (videoPath: string, { fresh, ...opts }: FetchOpts & { fresh?: boolean } = {}) =>
  fetchJSON<EmbeddedSubtitleList>(
    `${TRACKS}?${new URLSearchParams({ videoPath, ...(fresh ? { fresh: "1" } : {}) })}`,
    opts,
  );
export const previewTrack = (videoPath: string, index: number, opts?: FetchOpts) =>
  fetchJSON<EmbeddedTrackPreview>(
    `${TRACKS}/preview?${new URLSearchParams({ videoPath, index: String(index) })}`,
    opts,
  );
export const extractTracks = (body: { videoPath: string; revision: string; indexes: number[] }) =>
  fetchJSON<{ queued: number }>(TRACKS, { method: "POST", body: JSON.stringify(body) });
export type TranslateTrackRequest = { videoPath: string; revision: string; index: number } & (
  | { taskId: number }
  | { langCode: string; targetLang: string }
);
export const translateTrack = (body: TranslateTrackRequest) =>
  fetchJSON<{ jobId: number; taskId: number; created: boolean }>(`${TRACKS}/translate`, {
    method: "POST",
    body: JSON.stringify(body),
  });
export const previewExtraction = (request: ExtractionRequest, opts?: FetchOpts) =>
  fetchJSON<ExtractionPreview>(`${EXTRACTIONS}/preview`, { ...opts, method: "POST", body: JSON.stringify(request) });
export const startExtraction = (request: ExtractionRequest) =>
  fetchJSON<{ videos: number; tracks: number }>(EXTRACTIONS, { method: "POST", body: JSON.stringify(request) });
/** Stops one video's extraction, or all of them. Files already saved stay. */
export const cancelExtractions = (videoPath?: string) =>
  fetchJSON<{ cancelled: number }>(`${EXTRACTIONS}/cancel`, { method: "POST", body: JSON.stringify({ videoPath }) });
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
/** Removes the pending jobs among `ids` from the queue. */
export const deleteJobsApi = (ids: number[]) =>
  fetchJSON<{ ok: boolean; deleted: number }>("/jobs/delete-selected", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
/** Clears the finished jobs among `ids`. */
export const clearJobs = (ids: number[]) => fetchJSON("/jobs/clear", { method: "POST", body: JSON.stringify({ ids }) });
/** Moves the pending jobs among `ids` to the front of the queue, the first id first. */
export const runJobsNext = (ids: number[]) =>
  fetchJSON<{ ok: boolean; moved: number; ignored: number }>("/jobs/run-next", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
export const moveJobBack = (id: number) => fetchJSON(`/jobs/${id}/unpin`, { method: "POST" });
export const getJobPreview = (id: number, opts?: FetchOpts) => fetchJSON<JobPreview>(`/jobs/${id}/preview`, opts);
/** A finished job's title in its language: the saved one, else translated once and saved. */
export const translateJobTitle = (id: number) => fetchJSON<{ title: string }>(`/jobs/${id}/title`, { method: "POST" });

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
export const applyReviewFlag = (id: number, index: number, opts?: FetchOpts) =>
  fetchJSON<{ ok: boolean; updated: number }>(`/jobs/${id}/review-flags/${index}/apply`, { ...opts, method: "POST" });
export const applyAllReviewFlags = (id: number, opts?: FetchOpts) =>
  fetchJSON<ApplyAllResult>(`/jobs/${id}/review-flags/apply`, { ...opts, method: "POST" });
export const setReviewFlagDismissed = (id: number, index: number, dismissed: boolean, opts?: FetchOpts) =>
  fetchJSON<{ ok: boolean }>(`/jobs/${id}/review-flags/${index}`, {
    ...opts,
    method: "PUT",
    body: JSON.stringify({ dismissed }),
  });
/** Queues the review in `mode`, the one the owner confirmed. */
export const reviewJobNow = (id: number, mode: ActiveReviewMode, opts?: FetchOpts) =>
  fetchJSON<{ ok: boolean; mode: ActiveReviewMode }>(`/jobs/${id}/review`, {
    ...opts,
    method: "POST",
    body: JSON.stringify({ mode }),
  });
export const cancelJobReview = (id: number, opts?: FetchOpts) =>
  fetchJSON<{ ok: boolean }>(`/jobs/${id}/review`, { ...opts, method: "DELETE" });
export const fixJobQuality = (id: number, kinds: QualityKind[], opts?: FetchOpts) =>
  fetchJSON<QualityFixResult>(`/jobs/${id}/quality-fix`, {
    ...opts,
    method: "POST",
    body: JSON.stringify({ kinds } satisfies QualityFixRequest),
  });
/** Fix of every kind on each finished translation in `ids`, one after another on the server. */
export const fixJobsQuality = (ids: number[]) =>
  fetchJSON<BulkQualityFixResult>("/jobs/quality-fix", {
    method: "POST",
    body: JSON.stringify({ ids } satisfies BulkQualityFixRequest),
  });
export const getTranscriptCleanup = (id: number, opts?: FetchOpts) =>
  fetchJSON<CleanupChanges>(`/jobs/${id}/transcript-cleanup`, opts);
/** Puts back the cues the confirm named, from the list it was read from; refused when the server would restore others. */
export const restoreTranscriptCleanup = (id: number, confirmed: CleanupRestoreRequest, opts?: FetchOpts) =>
  fetchJSON<CleanupRestoreResult>(`/jobs/${id}/transcript-cleanup/restore`, {
    ...opts,
    method: "POST",
    body: JSON.stringify(confirmed),
  });
// URL for an <a href download> that streams the translated output file.
export const jobDownloadUrl = (id: number) => `${BASE}/jobs/${id}/download`;
/** The UTF-8 `filename*` first: the plain `filename` has every letter outside ASCII replaced. */
export const attachmentName = (disposition: string): string => {
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (utf8) {
    try {
      return decodeURIComponent(utf8);
    } catch {
      // A proxy can mangle the encoding; the plain name still downloads the file.
    }
  }
  return /filename="([^"]+)"/.exec(disposition)?.[1] ?? "bilingual.srt";
};
export const getBilingualJobDownload = async (id: number) => {
  const url = `${jobDownloadUrl(id)}?format=bilingual`;
  const response = await fetch(url);
  if (!response.ok) throw new ApiError("Bilingual export unavailable", response.status, url);
  return { blob: await response.blob(), name: attachmentName(response.headers.get("Content-Disposition") ?? "") };
};

// Queue
/** Starts the queue: every pending job, or only those among `ids`. */
export const startQueue = (ids?: number[]) =>
  fetchJSON<{ ok: boolean; outcome: QueueStartOutcome }>("/queue/start", {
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
  /** `waiting` holds for the shared GPU; `waiting_connection` for an LLM connection that answers. */
  status: "pending" | "waiting" | "waiting_connection" | "running" | "done";
  createdAt: number;
  finishedAt?: number;
  files: {
    name: string;
    status: "pending" | "working" | "done" | "error" | "cancelled";
    outputName?: string;
    error?: string;
  }[];
}
export const listConvertBatches = () => fetchJSON<{ batches: ConvertBatch[] }>("/convert/batches");
export const createConvertBatch = (body: ConvertRequest) =>
  fetchJSON<{ id: string }>("/convert/batches", { method: "POST", body: JSON.stringify(body) });
export const getConvertBatch = (id: string) => fetchJSON<ConvertBatch>(`/convert/batches/${encodeURIComponent(id)}`);
/** `removed`: the batch kept no output and is gone; `cancelled`: it ended and kept its finished files. */
export const cancelConvertBatch = (id: string) =>
  fetchJSON<{ result: "removed" | "cancelled" }>(`/convert/batches/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
  });
export const getConvertBatchFile = async (id: string, index: number) => {
  const response = await fetch(`/api/convert/batches/${encodeURIComponent(id)}/files/${index}`);
  if (!response.ok) throw new ApiError("Output unavailable", response.status, response.url);
  return response.text();
};

// Speech-to-text
export interface TranscriptionWork {
  id: string;
  batchId: string;
  kind: "file";
  input: string;
  request?: Record<string, unknown>;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progress: number;
  liveSegment?: LiveTranscriptionSegment;
  error?: string;
  outputPath?: string;
  outputFormat?: string;
  createdAt: string;
  updatedAt?: string;
  provider?: TranscriptionProvider;
  model?: string;
  plan?: {
    provider?: TranscriptionProvider;
    effective: {
      post_action?: TranscribePostAction;
      model: string;
      language: string;
      output_format: string;
      device: string;
      compute_type: string;
    };
    origins: { runOverrides: string[] };
    exportNote: boolean;
    audioOnlyUpload: boolean;
    blockers?: string[];
  };
  noteReady?: boolean;
  timingsMs?: Record<string, number>;
  checkpointHit?: boolean;
  uploadedBytes?: number;
  audioOnlyUploaded?: boolean;
}
export const queueTranscriptionWork = (
  inputs: Array<{ kind: "file"; input: string; request: Record<string, unknown> }>,
) =>
  fetchJSON<{ items: TranscriptionWork[] }>("/transcribe/work", { method: "POST", body: JSON.stringify({ inputs }) });
export const listTranscriptionWork = (opts?: FetchOpts) =>
  fetchJSON<{ items: TranscriptionWork[] }>("/transcribe/work", opts);
export const cancelTranscriptionWork = (id: string) =>
  fetchJSON<{ ok: boolean }>(`/transcribe/work/${encodeURIComponent(id)}/cancel`, { method: "POST" });
export const transcriptionWorkDownloadUrl = (id: string, note = false) =>
  `${BASE}/transcribe/work/${encodeURIComponent(id)}/download${note ? "?format=note" : ""}`;
export const listAgainTranscripts = (video: string, opts?: FetchOpts) =>
  fetchJSON<{ transcripts: TranscriptOnDisk[] }>(`/transcribe/again?${new URLSearchParams({ video })}`, opts);
export const planTranscribeAgain = (
  target: { video: string; transcript: string; language: string },
  opts?: FetchOpts,
) => fetchJSON<TranscribeAgainPlan>(`/transcribe/again/plan?${new URLSearchParams(target)}`, opts);
export const transcribeAgain = (request: TranscribeAgainRequest) =>
  fetchJSON<{ item: { id: string; input: string; status: string } }>("/transcribe/again", {
    method: "POST",
    body: JSON.stringify(request),
  });
export const getTranscriptionHealth = (opts?: FetchOpts, provider?: TranscriptionProvider) =>
  fetchJSON<TranscriptionHealth>(provider ? `/transcribe/health?provider=${provider}` : "/transcribe/health", opts);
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
/** Read, start or cancel the download a Lemonade server runs for one of its speech models. */
export const lemonadeDownload = (model: string, opts: FetchOpts & { method?: "POST" | "DELETE" } = {}) =>
  fetchJSON<{ download: LemonadeDownload | null }>(`/lemonade/models/${encodeURIComponent(model)}/download`, opts);
export const deleteWhisperModel = (model: string) =>
  fetchJSON<WhisperModelDeleteResult>(`/whisper/models/${encodeURIComponent(model)}`, { method: "DELETE" });

// YouTube
export const getYoutubeStatus = (opts?: FetchOpts) => fetchJSON<YoutubeStatus>("/youtube/status", opts);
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
export const getYoutubeNotesSyncState = (opts?: FetchOpts) =>
  fetchJSON<YoutubeNotesSyncState>("/youtube/notes/sync-state", opts);
export const getYoutubeSecondBrain = (opts?: FetchOpts) => fetchJSON<YoutubeSecondBrain>("/youtube/second-brain", opts);
export const getYoutubePipeline = (opts?: FetchOpts) => fetchJSON<YoutubePipeline>("/youtube/pipeline", opts);
export const getYoutubePlaylists = (opts?: FetchOpts) =>
  fetchJSON<{ playlists: YoutubePlaylist[]; channels?: YoutubeChannelSummary[] }>("/youtube/playlists", opts);
export const getYoutubePlacement = (opts?: FetchOpts) => fetchJSON<YoutubePlacementReport>("/youtube/placement", opts);
/** Every playlist still outside a channel folder, or only the ones named. */
export const moveYoutubeIntoChannelFolders = (playlistIds?: string[], withoutLinks = false) =>
  fetchJSON<YoutubePlacementReport>("/youtube/placement/move", {
    method: "POST",
    body: JSON.stringify({ playlistIds, withoutLinks }),
  });
export const setYoutubeChannelSharing = (key: string, shared: boolean) =>
  fetchJSON<{ channels: YoutubeChannelSummary[] }>(`/youtube/channels/${encodeURIComponent(key)}/sharing`, {
    method: "PUT",
    body: JSON.stringify({ shared }),
  });
export const renameYoutubeChannelFolder = (key: string, folder: string) =>
  fetchJSON<{ placement: YoutubePlacementReport }>(`/youtube/channels/${encodeURIComponent(key)}/folder`, {
    method: "PUT",
    body: JSON.stringify({ folder }),
  });
export const getYoutubeVideos = (playlistId: string, opts?: FetchOpts) =>
  fetchJSON<{ videos: YoutubeVideo[] }>(`/youtube/playlists/${encodeURIComponent(playlistId)}/videos`, opts);
export const previewYoutubePlaylist = (url: string, kind: "playlist" | "channel") =>
  fetchJSON<YoutubePreview>("/youtube/playlists/preview", { method: "POST", body: JSON.stringify({ url, kind }) });
export const followYoutubePlaylist = (
  payload: PlaylistInput & { url: string; title: string; channel?: string | null; channelId?: string | null },
) => fetchJSON<YoutubePlaylist>("/youtube/playlists", { method: "POST", body: JSON.stringify(payload) });
export const previewYoutubeFolderMove = (playlistId: string, folder: string) =>
  fetchJSON<YoutubeFolderMovePlan>(`/youtube/playlists/${encodeURIComponent(playlistId)}/folder/preview`, {
    method: "POST",
    body: JSON.stringify({ folder }),
  });
export type YoutubeFolderMoveResult =
  | { ok: true; playlist: YoutubePlaylist; plan: YoutubeFolderMovePlan }
  | { ok: false; error: string; plan?: YoutubeFolderMovePlan; failure?: YoutubeFolderMoveFailure };

export async function moveYoutubeFolder(playlistId: string, folder: string): Promise<YoutubeFolderMoveResult> {
  const res = await fetch(`${BASE}/youtube/playlists/${encodeURIComponent(playlistId)}/folder`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder }),
  });
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  return res.ok ? { ok: true, ...body } : { ok: false, error: body.error ?? `HTTP ${res.status}`, ...body };
}
export type YoutubeFolderMoveOutcome =
  | { ok: true; playlist: YoutubePlaylist }
  | {
      ok: false;
      error: string;
      code?: string;
      failure?: YoutubeFolderMoveFailure;
      refusal?: YoutubeFolderMoveRefusal;
      report?: YoutubeFolderMoveReport;
      fault?: YoutubeFolderMoveRecordFault;
    };

async function endYoutubeFolderMove(
  playlistId: string,
  route: string,
  init: RequestInit,
): Promise<YoutubeFolderMoveOutcome> {
  const res = await fetch(`${BASE}/youtube/playlists/${encodeURIComponent(playlistId)}/${route}`, init);
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  return res.ok ? { ok: true, ...body } : { ok: false, error: body.error ?? `HTTP ${res.status}`, ...body };
}
export const finishYoutubeFolderMove = (playlistId: string) =>
  endYoutubeFolderMove(playlistId, "folder/finish", { method: "POST" });
export const finishYoutubeFolderMoveAsFound = (playlistId: string, token: string) =>
  endYoutubeFolderMove(playlistId, "folder/finish-as-found", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
export const forgetYoutubeFolderMove = (playlistId: string) =>
  endYoutubeFolderMove(playlistId, "folder/move", { method: "DELETE" });
export const getYoutubeFolderMove = (playlistId: string, opts?: FetchOpts) =>
  fetchJSON<YoutubeFolderMoveReport>(`/youtube/playlists/${encodeURIComponent(playlistId)}/folder/move`, opts);
export const updateYoutubePlaylist = (playlistId: string, payload: Partial<PlaylistInput>) =>
  fetchJSON<YoutubePlaylist>(`/youtube/playlists/${encodeURIComponent(playlistId)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
export const changeYoutubeBackfill = (playlistId: string, backfill: YoutubeBackfill) =>
  fetchJSON<{ ok: true; kept: number; released: number; skipped: number }>(
    `/youtube/playlists/${encodeURIComponent(playlistId)}/backfill`,
    { method: "POST", body: JSON.stringify({ backfill }) },
  );
export const undoYoutubeBackfill = (playlistId: string) =>
  fetchJSON<{ ok: true; skipped: number }>(`/youtube/playlists/${encodeURIComponent(playlistId)}/backfill/undo`, {
    method: "POST",
  });
export const dismissYoutubeBackfillUndo = (playlistId: string) =>
  fetchJSON<{ ok: true }>(`/youtube/playlists/${encodeURIComponent(playlistId)}/backfill/undo`, { method: "DELETE" });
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
export const retryFailedYoutubeVideos = (playlistId: string) =>
  fetchJSON<YoutubeRetryAllResult>(`/youtube/playlists/${encodeURIComponent(playlistId)}/videos/retry`, {
    method: "POST",
  });
export const youtubeVideoAction = (videoId: string, action: YoutubeVideoAction) =>
  fetchJSON<YoutubeVideo>(`/youtube/videos/${encodeURIComponent(videoId)}/${action}`, { method: "POST" });
export const uploadYoutubeCookies = (content: string) =>
  fetchJSON<YoutubeStatus["cookies"]>("/youtube/cookies", { method: "PUT", body: JSON.stringify({ content }) });
export const removeYoutubeCookies = () => fetchJSON<YoutubeStatus["cookies"]>("/youtube/cookies", { method: "DELETE" });
export const updateYtdlp = () =>
  fetchJSON<{ path: string; version: string | null; output: string }>("/youtube/ytdlp/update", { method: "POST" });
