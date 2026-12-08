import type { ResolvedSource } from "./folder-settings.js";

export const SUBTITLE_INTAKE_FALLBACKS = ["off", "transcribe", "transcribe_and_translate"] as const;
export type SubtitleIntakeFallback = (typeof SUBTITLE_INTAKE_FALLBACKS)[number];
export type SubtitleIntakeAction =
  | Exclude<SubtitleIntakeFallback, "off">
  | "sidecar"
  | "embedded"
  | "imported"
  | "absent"
  | "settling"
  | "ambiguous"
  | "forced_only"
  | "language_mismatch"
  | "invalid_sidecar"
  | "bitmap"
  | "unsupported"
  | "probe_failed"
  | "import_failed"
  | "asr_unavailable"
  | "no_speech";

export type SubtitleIntakeRule = ResolvedSource & { fallback: SubtitleIntakeFallback };

export interface SubtitleIntakeDecision {
  action: SubtitleIntakeAction;
  language: string;
  file?: string;
  track?: number;
  revision?: string;
  fallbackLanguage?: string;
}

export const SUBTITLE_LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i;
