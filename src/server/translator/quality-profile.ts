/**
 * How wide and how fast subtitle text may be, per language. The numbers come
 * from Netflix's Timed Text Style Guides at partnerhelp.netflixstudios.com
 * (the article ids below), checked 2026-12-08.
 */
import { decodeNumericReferences, visibleCueText } from "./cues.js";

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
  /** Characters a line's length leaves out. */
  uncounted: RegExp | null;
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
  uncounted: null,
};
const CJK = { ...LATIN, halfWidth: HALF, cjk: true };

// Simplified Chinese (215986007) and Traditional Chinese (215994807) guides, which agree.
// They do not say how half-width characters count; this counts them as half, as the Japanese and Korean guides do.
const CHINESE: ScriptLimits = { ...CJK, lineWidth: 16, cps: 9, words: wordSegmenter("zh") };
// Japanese guide (215767517): 13 full-width characters on a horizontal line.
const JAPANESE: ScriptLimits = { ...CJK, lineWidth: 13, cps: 4, minDurationMs: 500, words: wordSegmenter("ja") };
// Korean guide (216001127): Latin characters, spaces and punctuation count as half.
const KOREAN: ScriptLimits = { ...CJK, lineWidth: 16, cps: 12, words: wordSegmenter("ko") };
// Russian (215346638), Hebrew (220636427) and Vietnamese (220447048) guides: 42 characters, 17 per second.
const SEVENTEEN_CPS: ScriptLimits = { ...LATIN, cps: 17 };
// Hindi guide (115003196707): 42 characters, 22 per second.
const HINDI: ScriptLimits = { ...LATIN, cps: 22 };
// Thai guide (220448308): 35 characters, "excluding all composite characters, i.e. tone marks, top and
// bottom vowels", and 17 per second. Reading speed here leaves the same marks out.
const THAI: ScriptLimits = { ...LATIN, lineWidth: 35, cps: 17, uncounted: /[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/u };

// Cantonese is written in Chinese characters, and Netflix has no guide of its own for it.
const LIMITS_BY_LANGUAGE: Record<string, ScriptLimits> = {
  zh: CHINESE,
  yue: CHINESE,
  ja: JAPANESE,
  ko: KOREAN,
  ru: SEVENTEEN_CPS,
  he: SEVENTEEN_CPS,
  heb: SEVENTEEN_CPS,
  vi: SEVENTEEN_CPS,
  hi: HINDI,
  th: THAI,
};

export function limitsFor(language: string): ScriptLimits {
  return LIMITS_BY_LANGUAGE[language.split("-")[0]] ?? LATIN;
}

// SRT files carry ASS override tags ({\an8}) that players read and never show.
const OVERRIDE_TAG = /\{\\[^}]*\}/g;
const PRINTABLE_ASCII = /^[\x20-\x7e]$/;

// The WebVTT named references; a player shows each as one character.
const NAMED_REFERENCES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  lrm: "",
  rlm: "",
};
const NAMED_REFERENCE = /&(amp|lt|gt|quot|apos|nbsp|lrm|rlm);/g;

/** The text a reader sees, which is what the limits measure. */
export function visibleText(text: string): string {
  const unmarked = visibleCueText(text, SRT_OR_VTT).replace(OVERRIDE_TAG, "");
  return decodeNumericReferences(unmarked).replace(NAMED_REFERENCE, (_, name: string) => NAMED_REFERENCES[name]);
}

function textWidth(text: string, limits: ScriptLimits): number {
  let width = 0;
  for (const char of text) {
    if (limits.uncounted?.test(char)) continue;
    width += PRINTABLE_ASCII.test(char) ? limits.halfWidth : FULL;
  }
  return width;
}

export function lineWidth(line: string, limits: ScriptLimits): number {
  return textWidth(visibleText(line).trim(), limits);
}

export function lineWidths(text: string, limits: ScriptLimits): number[] {
  return text.split("\n").map((line) => lineWidth(line, limits));
}
