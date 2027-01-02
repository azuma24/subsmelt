import { REVIEW_MODES } from "./review.js";

/**
 * Every setting the app stores, with the shape of its value. config.json and
 * the API carry settings as strings; this table says what each string must
 * be, so the server validates a save and reads a typed value from one place,
 * and the client can draw a numeric field's bounds from the same source.
 */
export type SettingSpec =
  | { kind: "string" }
  /** A string the API never returns in full: an API key or a token. */
  | { kind: "secret" }
  /** "1" or "0". */
  | { kind: "flag" }
  | { kind: "int"; min: number; max: number }
  | { kind: "enum"; values: readonly string[] }
  /** A JSON document another module parses (connections, rules, playlists). */
  | { kind: "json" };

const s = { kind: "string" } as const;
const secret = { kind: "secret" } as const;
const flag = { kind: "flag" } as const;
const json = { kind: "json" } as const;
const int = (min: number, max: number) => ({ kind: "int", min, max }) as const;
const oneOf = <const T extends readonly string[]>(values: T) => ({ kind: "enum", values }) as const;

export const SETTINGS = {
  // LLM
  llm_connections: json,
  llm_mode: oneOf(["single", "fallback", "parallel"]),
  // Split one file's chunks across every connection (parallel mode only).
  llm_split_file: flag,
  active_connection_id: s,
  // Library
  scan_exclude_folders: s,
  scan_profiles: json,
  translate_without_video: oneOf(["on", "off"]),
  // Subtitle tracks inside videos
  embedded_subtitles: flag,
  embedded_scan_extract: flag,
  // Codes to extract, first one first. Empty: what translation needs.
  embedded_languages: s,
  embedded_srt_copy: flag,
  // Translation engine
  context_window: int(0, 100),
  parallel_chunks: int(1, 32),
  request_timeout_s: int(10, 7200),
  refine_pass: flag,
  series_memory: flag,
  transcript_cleanup: flag,
  quality_checks: flag,
  review_pass: oneOf(REVIEW_MODES),
  // Find → replace rules run on cue text after speech-to-text and after translation (see corrections.ts).
  correction_rule_sets: json,
  auto_scan_interval: int(0, 10080),
  monthly_token_budget: int(0, 1_000_000_000_000),
  // Monitoring
  watcher_paused: flag,
  // A scan that would start more items than this starts none of them. 0 turns the hold off.
  scan_hold_limit: int(0, 100_000),
  // Speech-to-text
  transcription_enabled: flag,
  transcription_provider: oneOf(["whisper", "scribecrate", "lemonade"]),
  whisper_backend_url: s,
  whisper_backend_token: secret,
  scribecrate_backend_url: s,
  scribecrate_backend_token: secret,
  scribecrate_beam_size: s,
  scribecrate_temperature: s,
  scribecrate_initial_prompt: s,
  scribecrate_word_timestamps: flag,
  lemonade_backend_url: s,
  lemonade_backend_token: secret,
  lemonade_model: s,
  transcription_backend_url: s,
  transcription_backend_token: secret,
  transcription_model: s,
  transcription_device: s,
  transcription_language: s,
  transcription_sort_by: oneOf(["name", "date"]),
  transcription_sort_dir: oneOf(["asc", "desc"]),
  transcription_missing_subtitle_behavior: oneOf(["ask", "auto_transcribe", "auto_transcribe_and_translate"]),
  transcription_audio_only_upload: flag,
  gpu_shared: flag,
  convert_gpu_shared: flag,
  // YouTube
  youtube_download_dir: s,
  // Prompt
  prompt: s,
} as const satisfies Record<string, SettingSpec>;

export type SettingKey = keyof typeof SETTINGS;

/** The value a setting reads as once parsed: booleans for flags, numbers for numbers, unions for enums. */
export type SettingValue<K extends SettingKey> = (typeof SETTINGS)[K] extends { kind: "flag" }
  ? boolean
  : (typeof SETTINGS)[K] extends { kind: "int" }
    ? number
    : (typeof SETTINGS)[K] extends { kind: "enum"; values: readonly (infer V)[] }
      ? V
      : string;

export type TypedSettings = { [K in SettingKey]: SettingValue<K> };

export const SECRET_SETTING_KEYS: ReadonlySet<string> = new Set(
  Object.entries(SETTINGS)
    .filter(([, spec]) => spec.kind === "secret")
    .map(([key]) => key),
);

const INTEGER_SYNTAX = /^-?\d+$/;

/**
 * Why `value` is not a valid `key`, or null when it is (or when `key` is not
 * a setting at all, which the writable-key check reports separately).
 */
export function settingError(key: string, value: string): string | null {
  if (key === "scribecrate_beam_size" && value !== "" && !/^(?:[1-9]\d?|100)$/.test(value))
    return "Enter a beam size from 1 to 100 or leave it blank for the server default.";
  if (key === "scribecrate_temperature" && !/^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/.test(value))
    return "Temperature must be a number from 0 to 1.";
  if (key === "scribecrate_initial_prompt" && value.length > 2000)
    return "Use at most 2000 characters for the initial prompt.";
  const spec = (SETTINGS as Record<string, SettingSpec>)[key];
  if (!spec) return null;
  switch (spec.kind) {
    case "flag":
      return value === "1" || value === "0" ? null : `${key} must be 1 or 0`;
    case "enum":
      return spec.values.includes(value) ? null : `${key} must be one of ${spec.values.join(", ")}`;
    case "int": {
      // Plain decimal only: readers use parseInt, which would read "1e2" as 1
      // and "0x10" as 0, so anything Number() accepts but it does not would
      // pass here and mean something else at runtime.
      const parsed = INTEGER_SYNTAX.test(value) ? Number(value) : NaN;
      if (Number.isFinite(parsed) && parsed >= spec.min && parsed <= spec.max) return null;
      return `${key} must be a whole number from ${spec.min} to ${spec.max}`;
    }
    case "json":
      try {
        JSON.parse(value);
        return null;
      } catch {
        return `${key} must be valid JSON`;
      }
    default:
      return null;
  }
}
