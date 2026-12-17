import type { SubtitleCue } from "./convert.js";
import { strictCueTime } from "./srt-vtt.js";

const isAssFormat = (ext: string) => ext === "ass" || ext === "ssa";

/** Display text for plain-text SRT export. */
export function visibleCueText(text: string, ext: string): string {
  if (isAssFormat(ext)) {
    return text
      .replace(/\{\\[^}]*\}/g, "")
      .replace(/\\[Nn]/g, "\n")
      .replace(/\\h/g, " ");
  }
  return text
    .replace(/<\/?(?:b|i|u|s|font|c|v|lang|ruby|rt)(?=[\s.>])[^>]*>/gi, "")
    .replace(/<(?:\d+:)?\d{2}:\d{2}\.\d{3}>/g, "");
}

/** `&#233;` and `&#xE9;` as the character a player shows. */
export function decodeNumericReferences(text: string): string {
  return text.replace(/&#(x[\da-f]+|\d+);/gi, (entity, value: string) => {
    const hexadecimal = value[0].toLowerCase() === "x";
    const point = Number.parseInt(hexadecimal ? value.slice(1) : value, hexadecimal ? 16 : 10);
    return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  });
}

export function isBlankCueText(text: string, ext: string): boolean {
  let visible = visibleCueText(text, ext);
  if (!isAssFormat(ext)) {
    visible = decodeNumericReferences(visible.replace(/&(?:nbsp|lrm|rlm);/g, " "));
  }
  return visible.replace(/\p{Cf}/gu, "").trim().length === 0;
}

interface CueTrack {
  ext: string;
  cues: SubtitleCue[];
}

// An export into ASS/SSA truncates milliseconds. Other exports preserve the source clock.
function clockPrecision(source: CueTrack, target: CueTrack): number {
  return !isAssFormat(source.ext) && isAssFormat(target.ext) ? 10 : 1;
}

// A quality fix moves end times, never starts, so a start alone can identify a cue.
function matchingStart(source: SubtitleCue | undefined, target: SubtitleCue, precision: number): boolean {
  return sameClock(source?.data?.start, target.data?.start, precision);
}

function matchingEnd(source: SubtitleCue | undefined, target: SubtitleCue, precision: number): boolean {
  return sameClock(source?.data?.end, target.data?.end, precision);
}

function sameClock(
  source: number | string | undefined,
  target: number | string | undefined,
  precision: number,
): boolean {
  const from = strictCueTime(source);
  const to = strictCueTime(target);
  return from !== null && to !== null && (from === to || Math.floor(from / precision) * precision === to);
}

/** A newly translated file has no quality edits yet, so it must preserve every start and end. */
export function preservesCueTimings(source: CueTrack, target: CueTrack): boolean {
  const precision = clockPrecision(source, target);
  return (
    source.cues.length === target.cues.length &&
    target.cues.every((cue, row) => {
      const from = source.cues[row];
      return (
        (from.data?.start === cue.data?.start || matchingStart(from, cue, precision)) &&
        (from.data?.end === cue.data?.end || matchingEnd(from, cue, precision))
      );
    })
  );
}

/**
 * Among the source cues from `first` on that start when `cue` does, the one that also ends when it
 * does; `first` when none does, which is a cue whose end a fix moved.
 */
function rowSharingStart(source: SubtitleCue[], first: number, cue: SubtitleCue, precision: number): number {
  for (let row = first; row < source.length && matchingStart(source[row], cue, precision); row++) {
    if (matchingEnd(source[row], cue, precision)) return row;
  }
  return first;
}

/**
 * Whether the output's cues still sit where the source's do: one for one, or as
 * a subsequence of them when the output dropped cues. A source replaced since
 * the translation, with other timings or fewer cues, does not line up.
 */
export function outputFollowsSource(source: CueTrack, target: CueTrack): boolean {
  if (target.cues.length < source.cues.length) return alignShorterTranslation(source, target) !== undefined;
  if (target.cues.length > source.cues.length) return false;
  const precision = clockPrecision(source, target);
  return target.cues.every((cue, row) => {
    const from = source.cues[row];
    return matchingStart(from, cue, precision) || from.data?.start === cue.data?.start;
  });
}

/** Source row for each cue in a shorter output whose start times identify it as a subsequence. */
export function alignShorterTranslation(source: CueTrack, target: CueTrack): number[] | undefined {
  if (target.cues.length >= source.cues.length) return undefined;

  const precision = clockPrecision(source, target);
  const rows: number[] = [];
  let row = 0;
  for (const cue of target.cues) {
    while (row < source.cues.length && !matchingStart(source.cues[row], cue, precision)) row++;
    if (row === source.cues.length) return undefined;
    row = rowSharingStart(source.cues, row, cue, precision);
    rows.push(row++);
  }
  return rows;
}
