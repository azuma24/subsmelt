import { SETTINGS, type SettingValue } from "./settings.js";

export type TranscriptionProvider = SettingValue<"transcription_provider">;

export const transcriptionProviders = SETTINGS.transcription_provider.values;

export const isTranscriptionProvider = (value: unknown): value is TranscriptionProvider =>
  (transcriptionProviders as readonly unknown[]).includes(value);

/** Anything else, an unset or older value included, means SubSmelt's own backend. */
export const transcriptionProvider = (value: unknown): TranscriptionProvider =>
  isTranscriptionProvider(value) ? value : "whisper";

/** Turbo is faster but weaker outside English, and most videos here are not in English. */
export const LEMONADE_DEFAULT_MODEL = "Whisper-Large-v3";

/** One Whisper size a Lemonade server offers. It downloads a missing one on first use. */
export interface LemonadeModel {
  id: string;
  sizeGb?: number;
  downloaded: boolean;
}

/** A model download that the Lemonade server is running, or has just stopped. */
export interface LemonadeDownload {
  status: "downloading" | "cancelling" | "cancelled" | "failed" | "completed";
  downloadedBytes: number;
  totalBytes: number;
}

/** Provisional speech in media seconds. Only the final result can become a subtitle. */
export interface LiveTranscriptionSegment {
  start: number;
  end: number;
  text: string;
}

export const transcribePostActionValues = ["transcribe_only", "transcribe_and_translate"] as const;
export type TranscribePostAction = (typeof transcribePostActionValues)[number];
export type TranscriptionOutputFormat = "srt" | "vtt" | "txt" | "ass";

/** What every run asks for unless a retry replays an older attempt's choice. */
export const TRANSCRIPTION_OUTPUT_FORMAT: TranscriptionOutputFormat = "srt";
/** Valid on every device, and what every run used. */
export const TRANSCRIPTION_COMPUTE_TYPE = "int8";

export interface TranscriptionSubtitleQualityOptions {
  max_line_length?: number;
  max_subtitle_duration?: number;
}

export interface TranscriptionAdvancedOptions {
  /** Origin of saved options. Only server settings select the destination. */
  provider?: TranscriptionProvider;
  temperature?: number;
  beam_size?: number;
  patience?: number;
  condition_on_previous_text?: boolean;
  word_timestamps?: boolean;
  initial_prompt?: string;
}

export const transcriptionTimingPhases = [
  "gpuWait",
  "uploadPrepare",
  "upload",
  "uploadSave",
  "backendPreflight",
  "checkpoint",
  "audioExtract",
  "modelLoad",
  "asr",
  "render",
  "publish",
] as const;

export type TranscriptionTimings = Partial<Record<(typeof transcriptionTimingPhases)[number], number>>;

export type TranscriptionAttemptStatus = "running" | "succeeded" | "failed" | "cancelled";

/** One run in transcription-history.json and GET /api/transcription/history. */
export interface TranscriptionHistoryEntry {
  /** Older entries used the native Whisper service. */
  provider?: TranscriptionProvider;
  id: string;
  inputPath: string;
  outputPath: string;
  model: string;
  language: string;
  outputFormat: TranscriptionOutputFormat;
  postAction: TranscribePostAction;
  status: TranscriptionAttemptStatus;
  startedAt: string;
  finishedAt: string | null;
  durationSeconds: number | null;
  errorSummary: string | null;
  subtitleQuality?: TranscriptionSubtitleQualityOptions | null;
  advancedOptions?: TranscriptionAdvancedOptions | null;
  // Absent on attempts recorded before retries replayed them.
  device?: string;
  computeType?: string;
  overwrite?: boolean;
  audioStreamIndex?: number;
  audioOnlyUpload?: boolean;
  forceRecognition?: boolean;
  timingsMs?: TranscriptionTimings;
  checkpointHit?: boolean;
  uploadedBytes?: number;
  audioOnlyUploaded?: boolean;
}

/** Library and Transcribe replay the same choices, even for pre-provider history. */
export function transcriptionRetryRequest(attempt: TranscriptionHistoryEntry) {
  const provider = attempt.provider ?? attempt.advancedOptions?.provider ?? "whisper";
  return {
    postAction: attempt.postAction,
    outputFormat: attempt.outputFormat,
    language: attempt.language,
    audioStreamIndex: attempt.audioStreamIndex,
    audioOnlyUpload: attempt.audioOnlyUpload,
    overwrite: attempt.overwrite === true,
    advancedOptions: { ...attempt.advancedOptions, provider },
    ...(provider === "whisper" && {
      model: attempt.model,
      device: attempt.device,
      computeType: attempt.computeType,
      forceRecognition: attempt.forceRecognition,
    }),
  };
}

export type ModelEngine = "whisper" | "whispercpp" | "nemotron";

/** Fallback for a model the backend sent no `engine` for; the backend's field wins. */
export function modelEngine(id: string): ModelEngine {
  const lower = id.toLowerCase();
  if (lower.startsWith("whispercpp")) return "whispercpp";
  if (lower.startsWith("nemotron")) return "nemotron";
  return "whisper";
}

/** The machine a speech-to-text backend runs on, as capabilities.host reports it. */
export interface BackendHost {
  os: "macos" | "windows" | "linux";
  arch: string;
  accelerator: "metal" | "cuda" | "cpu";
  gpuName: string | null;
  memoryMb: number;
}

/** A backend that predates capabilities.host only tells us whether it offers cuda. */
export interface LegacyHost {
  os: "unknown";
  accelerator: "cuda" | "cpu";
}

export type TranscriptionHost = BackendHost | LegacyHost;

/** What the connected backend can do; every screen decides what to show from this. */
export function transcriptionHost(capabilities?: { host?: BackendHost; devices?: string[] }): TranscriptionHost {
  if (capabilities?.host) return capabilities.host;
  return { os: "unknown", accelerator: capabilities?.devices?.includes("cuda") ? "cuda" : "cpu" };
}

export interface ModelSupports {
  prompt: boolean;
  beamSize: boolean;
  conditionOnPreviousText: boolean;
  vad: boolean;
  computeType: boolean;
  wordTimestamps: boolean;
  translateTask: boolean;
}

/** What a speech-to-text model can do, as the backend describes it in capabilities.modelInfo and on GET /models. */
export interface WhisperModelDescriptor {
  id: string;
  engine: ModelEngine;
  label: string;
  sizeMb?: number;
  requiredRamMb?: number;
  requiredVramMb?: number;
  languages: "all" | string[];
  supports: ModelSupports;
  available: boolean;
  unavailableReason: string | null;
}

/** Model Manager: one row per backend-known model. Backends before 0.6.0 send only id, downloaded, sizes and cachePath. */
export interface WhisperModelInfo extends Partial<Omit<WhisperModelDescriptor, "id">> {
  id: string;
  downloaded: boolean;
  cachePath?: string | null;
  download?: WhisperModelDownloadOperation;
}

export interface WhisperModelDownloadProgress {
  pct: number;
  downloadedMb?: number;
  totalMb?: number;
}

export interface WhisperModelDownloadOperation {
  id: string;
  model: string;
  status: "running" | "cancelling" | "succeeded" | "failed" | "cancelled";
  progress?: WhisperModelDownloadProgress;
  cachePath?: string | null;
  error?: string;
}

export interface WhisperModelDownloadResult {
  ok: boolean;
  model: string;
  cachePath?: string | null;
}

export interface WhisperModelDeleteResult {
  ok: boolean;
  freedMb?: number;
}

/** How the backend's cache stands for the selected model, as its health check reports it. */
export interface TranscriptionModelCache {
  model?: string;
  cached?: boolean | null;
  cacheRoot?: string;
  cachePath?: string | null;
  firstRunDownloadExpected?: boolean;
  requiredRamMb?: number;
  recommendedRamMb?: number;
  suggestedModel?: string | null;
  warning?: string;
}

/** GET /api/transcription/health. */
export interface TranscriptionHealth {
  ok: boolean;
  endpointReachable: boolean;
  backendUrl?: string;
  reason?: string;
  message?: string;
  health?: {
    service?: string;
    ffmpeg?: boolean;
    totalRamMb?: number;
    availableRamMb?: number;
    modelCache?: TranscriptionModelCache;
    /** False when the backend needs a token and ours did not match; null when it needs none. */
    tokenAccepted?: boolean | null;
    capabilities?: {
      lemonadeModels?: LemonadeModel[];
      version?: string;
      host?: BackendHost;
      gpus?: { name?: string; total_vram_mb?: number; free_vram_mb?: number }[];
      models?: string[];
      modelInfo?: WhisperModelDescriptor[];
      nemoSpeech?: { available: boolean; version: string | null };
      devices?: string[];
      computeTypes?: string[];
      cpuThreads?: number | null;
      maxBeamSize?: number;
      liveText?: boolean;
      openaiAudio?: boolean;
      outputFormats?: string[];
      audioStreamSelection?: boolean;
      vad?: boolean;
      advancedOptions?: {
        temperature?: boolean;
        beamSize?: boolean;
        patience?: boolean;
        conditionOnPreviousText?: boolean;
        wordTimestamps?: boolean;
        initialPrompt?: boolean;
      };
    };
  };
}
