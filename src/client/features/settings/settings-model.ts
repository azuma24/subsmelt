/**
 * Client-side typed view over the settings the server stores as
 * `Record<string, string>` (see src/server/config.ts DEFAULT_SETTINGS).
 *
 * The server's wire format is unchanged: settings are sent and received as a
 * flat map of string values. This module provides:
 *
 *   - `ClientSettings`: a typed, partial view of the known setting keys. It is
 *     deliberately a *view*, not a rewrite — most values are strings the server
 *     expects verbatim, and several are "0"/"1" string-booleans kept as strings
 *     so the save payload shape never changes.
 *   - `getBool`: a safe accessor for string-boolean and real boolean keys.
 */

import type { ReviewMode } from "../../../shared/review";
import type { TranscriptionProvider } from "../../../shared/transcription";

/**
 * String-boolean: the server stores certain toggles as the literal strings
 * "0" (off) and "1" (on). Kept as strings so the wire format is preserved.
 */
export type StringBool = "0" | "1";

/**
 * Typed view of the known client settings. Every field is optional because the
 * server may omit keys (defaults are merged server-side) and the client also
 * carries a few transient, non-persisted underscore-prefixed keys.
 *
 * NOTE: This is a structural superset used for reads only. The actual state and
 * save payload remain `Record<string, unknown>` / `Record<string, string>` so
 * the existing autosave/debounce logic and the server wire format are untouched.
 */
export interface ClientSettings {
  // ── LLM connection ──
  llm_connections?: string; // JSON array of connections
  llm_mode?: string; // "single" | "fallback" | "parallel"
  llm_split_file?: StringBool;
  active_connection_id?: string;

  // ── Sources & monitoring ──
  scan_exclude_folders?: string;
  scan_profiles?: string; // JSON array
  translate_without_video?: string; // "on" | "off"
  auto_scan_interval?: string;
  monthly_token_budget?: string;
  scan_hold_limit?: string;
  embedded_subtitles?: StringBool;
  embedded_scan_extract?: StringBool;
  embedded_languages?: string;
  embedded_srt_copy?: StringBool;

  // ── Translation engine ──
  context_window?: string;
  parallel_chunks?: string;
  request_timeout_s?: string;
  refine_pass?: StringBool;
  series_memory?: StringBool;
  transcript_cleanup?: StringBool;
  quality_checks?: StringBool;
  review_pass?: ReviewMode;
  prompt?: string;

  // ── Speech-to-text ──
  transcription_enabled?: StringBool;
  transcription_provider?: TranscriptionProvider;
  whisper_backend_url?: string;
  whisper_backend_token?: string;
  scribecrate_backend_url?: string;
  scribecrate_backend_token?: string;
  scribecrate_beam_size?: string;
  scribecrate_temperature?: string;
  scribecrate_initial_prompt?: string;
  scribecrate_word_timestamps?: StringBool;
  lemonade_backend_url?: string;
  lemonade_backend_token?: string;
  lemonade_model?: string;
  transcription_backend_url?: string;
  transcription_model?: string;
  transcription_device?: string;
  transcription_language?: string;
  transcription_missing_subtitle_behavior?: string;

  // ── Transient / server-injected, not persisted by the client ──
  _watcher_running?: boolean;
  _media_dir?: string;
  /** config.json exists but could not be parsed; nothing is saved until it is replaced. */
  _config_load_error?: { file: string; backup: string; message: string } | null;

  // Forward-compatible: tolerate keys the client doesn't yet model.
  [key: string]: unknown;
}

/** GET /api/settings sends this in place of a saved secret (REDACTED_SECRET in src/server/connections.ts). */
export const REDACTED_SECRET = "__SUBSMELT_SECRET_REDACTED__";

/** The server's default `parallel_chunks`, for a settings object that lacks one. */
export const DEFAULT_PARALLEL_CHUNKS = "1";

/**
 * Boolean accessor. The codebase stores toggles two ways:
 *   - as the string "1"/"0" (persisted settings), or
 *   - as a real boolean (transient keys like `_watcher_running`).
 *
 * `getBool` normalizes both: "1" → true, "0"/anything-else → false; real
 * booleans pass through. This subsumes the old `bool()` helper while also
 * correctly reading the string-boolean settings.
 */
export function getBool(settings: ClientSettings, key: string, fallback = false): boolean {
  const v = settings[key];
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v === "1";
  return fallback;
}
