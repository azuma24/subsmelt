import { cuesOf, parseSubtitle, type SubtitleCue } from "./convert.js";
import { strictCueTime, stringifySubtitle, type SubtitleCueNode } from "./srt-vtt.js";
import { visibleCueText } from "./cues.js";

interface TimedTrack {
  ext: string;
  cues: SubtitleCue[];
  invalidTiming: boolean;
}

export function matchBilingualClocks(source: TimedTrack, target: TimedTrack) {
  if (
    source.invalidTiming ||
    target.invalidTiming ||
    !source.cues.length ||
    source.cues.length !== target.cues.length
  ) {
    return null;
  }

  // ASS/SSA conversion rounds millisecond clocks down to centiseconds.
  const tolerance = [source.ext, target.ext].some((ext) => ext === "ass" || ext === "ssa") ? 9 : 0;
  const clocks: { start: number; end: number }[] = [];
  for (const [index, cue] of source.cues.entries()) {
    const other = target.cues[index];
    const start = strictCueTime(cue.data?.start);
    const end = strictCueTime(cue.data?.end);
    const targetStart = strictCueTime(other.data?.start);
    const targetEnd = strictCueTime(other.data?.end);
    if (
      start === null ||
      end === null ||
      end <= start ||
      targetStart === null ||
      targetEnd === null ||
      targetEnd <= targetStart ||
      Math.abs(start - targetStart) > tolerance
    ) {
      return null;
    }
    // Cues pair by start time. A quality fix may have moved the translation's end, and its timing wins.
    clocks.push({ start, end: Math.abs(end - targetEnd) > tolerance ? targetEnd : end });
  }
  return clocks;
}

export function parseTimedTrack(content: string, ext: string): TimedTrack {
  let invalidTiming = false;
  const cues = cuesOf(
    parseSubtitle(content, ext, () => {
      invalidTiming = true;
    }),
  );
  return { ext, cues, invalidTiming };
}

export function bilingualSrt(
  source: { content: string; ext: string },
  target: { content: string; ext: string },
): string | null {
  const original = parseTimedTrack(source.content, source.ext);
  const translated = parseTimedTrack(target.content, target.ext);
  const clocks = matchBilingualClocks(original, translated);
  if (!clocks) return null;

  const cues: SubtitleCueNode[] = clocks.map(({ start, end }, index) => {
    const text = [
      visibleCueText(original.cues[index].data?.text ?? "", source.ext).trim(),
      visibleCueText(translated.cues[index].data?.text ?? "", target.ext).trim(),
    ]
      .filter(Boolean)
      .join("\n");
    return { type: "cue", data: { start, end, text } };
  });
  return stringifySubtitle(cues, "SRT");
}
