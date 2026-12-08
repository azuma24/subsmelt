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

export function isBlankCueText(text: string, ext: string): boolean {
  let visible = visibleCueText(text, ext);
  if (!isAssFormat(ext)) {
    visible = visible.replace(/&(?:nbsp|lrm|rlm);/g, " ").replace(/&#(x[\da-f]+|\d+);/gi, (entity, value: string) => {
      const hexadecimal = value[0].toLowerCase() === "x";
      const point = Number.parseInt(hexadecimal ? value.slice(1) : value, hexadecimal ? 16 : 10);
      return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    });
  }
  return visible.replace(/[\u200e\u200f]/g, "").trim().length === 0;
}

interface CueTrack {
  ext: string;
  cues: SubtitleCue[];
}

// An export into ASS/SSA truncates milliseconds. Other exports preserve the source clock.
function clockPrecision(source: CueTrack, target: CueTrack): number {
  return !isAssFormat(source.ext) && isAssFormat(target.ext) ? 10 : 1;
}

// Start times alone identify a cue: a quality fix moves end times, never starts.
function matchingStart(source: SubtitleCue | undefined, target: SubtitleCue, precision: number): boolean {
  const start = strictCueTime(source?.data?.start);
  const targetStart = strictCueTime(target.data?.start);
  return (
    start !== null &&
    targetStart !== null &&
    (start === targetStart || Math.floor(start / precision) * precision === targetStart)
  );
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
    rows.push(row++);
  }
  return rows;
}
