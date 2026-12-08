/**
 * How wide and how fast subtitle text may be, per script. The numbers come
 * from Netflix's Timed Text Style Guides at partnerhelp.netflixstudios.com
 * (the article ids below), checked 2026-12-08.
 */
import { visibleCueText } from "./cues.js";

export const SRT_OR_VTT = "srt";

export interface ScriptLimits {
  lineWidth: number;
  maxLines: number;
  cps: number;
  minDurationMs: number;
  halfWidth: number;
  cjk: boolean;
  /** Where a CJK line may break between two characters: only where a word ends. Null where the runtime has no segmenter for the language. */
  words: Intl.Segmenter | null;
}

// General Requirements (215758617): at least 5/6 of a second and at most 7 seconds on screen.
const MIN_DURATION_MS = 833;
export const MAX_DURATION_MS = 7000;
// Every guide allows two lines per cue.
const MAX_LINES = 2;
const FULL = 1;
const HALF = 0.5;

const wordSegmenter = (locale: string): Intl.Segmenter | null =>
  Intl.Segmenter.supportedLocalesOf(locale).length > 0 ? new Intl.Segmenter(locale, { granularity: "word" }) : null;

// English (USA) guide (217350977).
const LATIN: ScriptLimits = {
  lineWidth: 42,
  maxLines: MAX_LINES,
  cps: 20,
  minDurationMs: MIN_DURATION_MS,
  halfWidth: FULL,
  cjk: false,
  words: null,
};
const CJK = { ...LATIN, halfWidth: HALF, cjk: true };

const LIMITS = {
  latin: LATIN,
  // Simplified Chinese (215986007) and Traditional Chinese (215994807) guides, which agree.
  // They do not say how half-width characters count; this counts them as half, as the Japanese and Korean guides do.
  chinese: { ...CJK, lineWidth: 16, cps: 9, words: wordSegmenter("zh") },
  // Japanese guide (215767517): 13 full-width characters on a horizontal line.
  japanese: { ...CJK, lineWidth: 13, cps: 4, minDurationMs: 500, words: wordSegmenter("ja") },
  // Korean guide (216001127): Latin characters, spaces and punctuation count as half.
  korean: { ...CJK, lineWidth: 16, cps: 12, words: wordSegmenter("ko") },
} satisfies Record<string, ScriptLimits>;

const SCRIPT_BY_LANGUAGE: Record<string, keyof typeof LIMITS> = { ja: "japanese", ko: "korean", zh: "chinese" };

export function limitsFor(language: string): ScriptLimits {
  return LIMITS[SCRIPT_BY_LANGUAGE[language.split("-")[0]] ?? "latin"];
}

// SRT files carry ASS override tags ({\an8}) that players read and never show.
const OVERRIDE_TAG = /\{\\[^}]*\}/g;
const PRINTABLE_ASCII = /^[\x20-\x7e]$/;

export function visibleText(text: string): string {
  return visibleCueText(text, SRT_OR_VTT).replace(OVERRIDE_TAG, "");
}

function textWidth(text: string, limits: ScriptLimits): number {
  let width = 0;
  for (const char of text) width += PRINTABLE_ASCII.test(char) ? limits.halfWidth : FULL;
  return width;
}

export function lineWidth(line: string, limits: ScriptLimits): number {
  return textWidth(visibleText(line).trim(), limits);
}

export function lineWidths(text: string, limits: ScriptLimits): number[] {
  return text.split("\n").map((line) => lineWidth(line, limits));
}
