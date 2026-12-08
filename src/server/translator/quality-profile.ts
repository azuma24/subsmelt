/**
 * How wide and how fast subtitle text may be, per script. The numbers come
 * from Netflix's Timed Text Style Guides at partnerhelp.netflixstudios.com
 * (the article ids below), checked 2026-12-08.
 */
import { visibleCueText } from "./cues.js";

export interface ScriptLimits {
  /** Widest line, in characters. */
  lineWidth: number;
  /** Most characters per second. */
  cps: number;
  minDurationMs: number;
  /** The width of a half-width character (printable ASCII): the CJK guides count one as half. */
  halfWidth: number;
  /** Whether a line may break between two CJK characters, and a break between two of them joins with no space. */
  cjk: boolean;
}

// General Requirements (215758617): at least 5/6 of a second and at most 7 seconds on screen.
const MIN_DURATION_MS = 833;
export const MAX_DURATION_MS = 7000;
const FULL = 1;
const HALF = 0.5;

const LIMITS = {
  // English (USA) guide (217350977).
  latin: { lineWidth: 42, cps: 20, minDurationMs: MIN_DURATION_MS, halfWidth: FULL, cjk: false },
  // Simplified Chinese (215986007) and Traditional Chinese (215994807) guides, which agree.
  chinese: { lineWidth: 16, cps: 9, minDurationMs: MIN_DURATION_MS, halfWidth: HALF, cjk: true },
  // Japanese guide (215767517): 13 full-width characters on a horizontal line.
  japanese: { lineWidth: 13, cps: 4, minDurationMs: 500, halfWidth: HALF, cjk: true },
  // Korean guide (216001127): Latin characters, spaces and punctuation count as half.
  korean: { lineWidth: 16, cps: 12, minDurationMs: MIN_DURATION_MS, halfWidth: HALF, cjk: true },
} satisfies Record<string, ScriptLimits>;

const SCRIPT_BY_LANGUAGE: Record<string, keyof typeof LIMITS> = { ja: "japanese", ko: "korean", zh: "chinese" };

/** The limits for a language key as taskTargetLanguage gives it ("en", "ja", "zh-Hant"). */
export function limitsFor(language: string): ScriptLimits {
  return LIMITS[SCRIPT_BY_LANGUAGE[language.split("-")[0]] ?? "latin"];
}

// SRT files carry ASS override tags ({\an8}) that players read and never show.
const OVERRIDE_TAG = /\{\\[^}]*\}/g;
const PRINTABLE_ASCII = /^[\x20-\x7e]$/;

/** What a viewer reads: the text without styling tags. visibleCueText reads SRT and VTT alike. */
export function visibleText(text: string): string {
  return visibleCueText(text, "srt").replace(OVERRIDE_TAG, "");
}

function textWidth(text: string, limits: ScriptLimits): number {
  let width = 0;
  for (const char of text) width += PRINTABLE_ASCII.test(char) ? limits.halfWidth : FULL;
  return width;
}

/** One line's width on screen. */
export function lineWidth(line: string, limits: ScriptLimits): number {
  return textWidth(visibleText(line).trim(), limits);
}

/** The width of every line of a cue. */
export function lineWidths(text: string, limits: ScriptLimits): number[] {
  return text.split("\n").map((line) => lineWidth(line, limits));
}
