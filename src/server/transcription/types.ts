import type { Response } from "undici";
import type {
  LiveTranscriptionSegment,
  ModelEngine,
  ModelSupports,
  TranscribePostAction,
  TranscriptionAdvancedOptions,
  TranscriptionOutputFormat,
  TranscriptionSubtitleQualityOptions,
  TranscriptionTimings,
  WhisperModelDeleteResult,
  WhisperModelDescriptor,
  WhisperModelDownloadOperation,
  WhisperModelDownloadProgress,
  WhisperModelDownloadResult,
  WhisperModelInfo,
} from "../../shared/transcription.js";

export { transcribePostActionValues } from "../../shared/transcription.js";
export type {
  ModelEngine,
  ModelSupports,
  TranscribePostAction,
  TranscriptionAdvancedOptions,
  TranscriptionOutputFormat,
  TranscriptionSubtitleQualityOptions,
  WhisperModelDeleteResult,
  WhisperModelDescriptor,
  WhisperModelDownloadOperation,
  WhisperModelDownloadProgress,
  WhisperModelDownloadResult,
  WhisperModelInfo,
};

export interface TranscriptionSettings {
  transcription_provider?: string;
  transcription_backend_url?: string;
  transcription_backend_token?: string;
  scribecrate_beam_size?: string;
  scribecrate_temperature?: string;
  scribecrate_initial_prompt?: string;
  scribecrate_word_timestamps?: string;
  lemonade_model?: string;
  transcription_model?: string;
  transcription_device?: string;
  transcription_language?: string;
  transcription_audio_only_upload?: string;
}

// Per-run overrides that win over the global Settings values (Whisper page lets
// the user pick model/device/compute/language for a specific batch).
export interface TranscriptionOverrides {
  model?: string;
  language?: string;
  device?: string;
  compute_type?: string;
  audio_stream_index?: number;
  audio_only_upload?: boolean;
  force_recognition?: boolean;
  // A history retry replays the advanced options its attempt ran with.
  advanced_options?: TranscriptionAdvancedOptions;
}

export interface BuildTranscriptionRequestOptions {
  videoPath: string;
  mediaDir: string;
  settings: TranscriptionSettings;
  outputFormat?: TranscriptionOutputFormat;
  postAction?: TranscribePostAction;
  overrides?: TranscriptionOverrides;
}

export interface BackendTranscriptionRequest {
  output_format: TranscriptionOutputFormat;
  model: string;
  language: string;
  device: string;
  compute_type: string;
  use_vad: boolean;
  audio_stream_index?: number;
  source_audio_stream_index?: number;
  force_recognition?: boolean;
  post_action: TranscribePostAction;
  subtitle_quality?: TranscriptionSubtitleQualityOptions;
  advanced_options?: TranscriptionAdvancedOptions;
  // The backend converts a Chinese transcript to this script (OpenCC).
  chinese_script?: "zh-TW" | "zh-CN";
}

export interface BackendTranscriptionResponse {
  ok: boolean;
  // SubSmelt writes the returned subtitle content locally.
  content?: string;
  language?: string;
  segments?: number;
  duration_seconds?: number;
  timings_ms?: TranscriptionTimings;
  checkpoint_hit?: boolean;
  error?: string;
  detail?: unknown;
}

export interface TranscribeBackendOptions {
  // Timeout in seconds (default 30 minutes): a total for the JSON endpoints, an
  // idle timeout reset by every line for the streamed ones.
  timeoutSeconds?: number;
  // Optional shared-secret token sent as `Authorization: Bearer <token>`.
  token?: string;
  // Aborting this signal cancels the HTTP request.
  signal?: AbortSignal;
  onMetrics?: (metrics: { timingsMs: TranscriptionTimings; checkpointHit?: boolean }) => void;
}

export interface TranscriptionProgressUpdate {
  pct: number;
  processedSeconds: number;
  totalSeconds: number;
}

export interface TranscribeStreamingOptions extends TranscribeBackendOptions {
  onSegment?: (segment: LiveTranscriptionSegment) => void;
  // Called once per backend progress line.
  onProgress?: (update: TranscriptionProgressUpdate) => void;
  // Called on a backend phase line for a live status hint.
  onPhase?: (phase: string) => void;
  onHeaders?: (response: Response) => void;
}

export interface BackendCapabilities {
  models?: string[];
  audioStreamSelection?: boolean;
  modelInfo?: WhisperModelDescriptor[];
  nemoSpeech?: { available: boolean; version: string | null };
  [key: string]: unknown;
}

export interface BackendHealthResponse {
  capabilities?: BackendCapabilities;
  /** False when the backend requires a token and refuses the one sent; null when it requires none. */
  tokenAccepted?: boolean | null;
  [key: string]: unknown;
}

export interface DownloadBackendModelOptions {
  token?: string;
  timeoutMs?: number;
  onProgress?: (update: WhisperModelDownloadProgress) => void;
}
