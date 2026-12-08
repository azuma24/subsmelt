/**
 * Subtitle quality checks and their rule-based fixes, over plain timed cues.
 * Checks find cues that are too fast to read, overlap the next cue, show too
 * briefly or hold an over-long line; fixes move end times and line breaks
 * only, never a start, a cue's place, or a word.
 */
import { QUALITY_KINDS, type QualityFlag, type QualityKind } from "../../shared/quality.js";
import { isBlankCueText } from "./cues.js";
import { limitsFor, lineWidths, MAX_DURATION_MS, type ScriptLimits } from "./quality-profile.js";
import { rewrapLongLines } from "./quality-wrap.js";

/** A cue as the checks and fixes read it, with times in milliseconds. */
export interface TimedCue {
  start: number;
  end: number;
  text: string;
}

interface MeasuredCue {
  cue: TimedCue;
  next: TimedCue | undefined;
  duration: number;
  /** Width of each line; a reader's characters per second count no line break. */
  lines: number[];
}

type Breach = Pick<QualityFlag, "value" | "limit">;

const MS_PER_SECOND = 1000;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const oneDecimal = (value: number) => Math.round(value * 10) / 10;
// isBlankCueText reads SRT and VTT alike.
const isBlank = (cue: TimedCue) => isBlankCueText(cue.text, "srt");

const CHECKS: Record<QualityKind, (cue: MeasuredCue, limits: ScriptLimits) => Breach | null> = {
  cps: ({ duration, lines }, limits) => {
    if (duration <= 0) return null;
    const cps = sum(lines) / (duration / MS_PER_SECOND);
    return cps > limits.cps ? { value: oneDecimal(cps), limit: limits.cps } : null;
  },
  overlap: ({ cue, next }) => (next && cue.end > next.start ? { value: cue.end - next.start, limit: 0 } : null),
  long_line: ({ lines }, limits) => {
    const widest = Math.max(...lines);
    return widest > limits.lineWidth ? { value: widest, limit: limits.lineWidth } : null;
  },
  short: ({ duration }, limits) =>
    duration < limits.minDurationMs ? { value: duration, limit: limits.minDurationMs } : null,
};

/** A blank cue takes no time to read, but it still covers the cue after it. */
const BLANK_CUE_KINDS: ReadonlySet<QualityKind> = new Set(["overlap"]);

/** Every flag in `cues`, in cue order and then in QUALITY_KINDS order. `language` is a taskTargetLanguage key. */
export function checkCues(cues: readonly TimedCue[], language: string): QualityFlag[] {
  const limits = limitsFor(language);
  return cues.flatMap((cue, position) => {
    const measured = {
      cue,
      next: cues[position + 1],
      duration: cue.end - cue.start,
      lines: lineWidths(cue.text, limits),
    };
    const blank = isBlank(cue);
    return QUALITY_KINDS.flatMap((kind) => {
      const breach = blank && !BLANK_CUE_KINDS.has(kind) ? null : CHECKS[kind](measured, limits);
      return breach ? [{ index: position + 1, kind, ...breach }] : [];
    });
  });
}

/** How long a cue must stay on screen to pass each timing rule. */
const NEEDED_MS: Partial<Record<QualityKind, (cue: TimedCue, limits: ScriptLimits) => number>> = {
  short: (_cue, limits) => limits.minDurationMs,
  // Read from the text alone, not the current duration, so a second run finds nothing left to extend.
  cps: (cue, limits) => Math.ceil((sum(lineWidths(cue.text, limits)) / limits.cps) * MS_PER_SECOND),
};

type Fix = (
  cue: TimedCue,
  next: TimedCue | undefined,
  kinds: ReadonlySet<QualityKind>,
  limits: ScriptLimits,
) => TimedCue;

const endBeforeNext: Fix = (cue, next) =>
  next && cue.end > next.start && next.start > cue.start ? { ...cue, end: next.start } : cue;

const rewrap: Fix = (cue, _next, _kinds, limits) => {
  if (isBlank(cue)) return cue;
  const text = rewrapLongLines(cue.text, limits);
  return text === cue.text ? cue : { ...cue, text };
};

/** Stretches the end into the free time before the next cue, up to the longest a cue may stay; never shortens. */
const extendIntoFreeTime: Fix = (cue, next, kinds, limits) => {
  if (isBlank(cue)) return cue;
  const needed = [...kinds].map((kind) => NEEDED_MS[kind]?.(cue, limits) ?? 0);
  const target = Math.min(Math.max(...needed), MAX_DURATION_MS);
  const end = Math.max(cue.end, Math.min(cue.start + target, next?.start ?? Number.POSITIVE_INFINITY));
  return end === cue.end ? cue : { ...cue, end };
};

/**
 * Each fix with the kinds that select it, in the order they run. Overlaps
 * first, so an extension stops at the next cue; line breaks before the
 * extension, because turning a break into a space widens the text the cps
 * target is read from.
 */
const FIXES: ReadonlyArray<{ kinds: readonly QualityKind[]; fix: Fix }> = [
  { kinds: ["overlap"], fix: endBeforeNext },
  { kinds: ["long_line"], fix: rewrap },
  { kinds: ["short", "cps"], fix: extendIntoFreeTime },
];

/** The cues with the selected kinds fixed where the rules can; running it on its own output changes nothing. */
export function fixCues(cues: readonly TimedCue[], kinds: readonly QualityKind[], language: string): TimedCue[] {
  const selected: ReadonlySet<QualityKind> = new Set(kinds);
  const limits = limitsFor(language);
  return FIXES.filter((entry) => entry.kinds.some((kind) => selected.has(kind))).reduce<TimedCue[]>(
    (current, { fix }) => current.map((cue, position) => fix(cue, current[position + 1], selected, limits)),
    [...cues],
  );
}
