import { QUALITY_KINDS, type QualityFlag, type QualityKind, type QualityKindCount } from "../../shared/quality.js";
import { isBlankCueText } from "./cues.js";
import {
  limitsFor,
  measureText,
  measureTexts,
  MAX_DURATION_MS,
  SRT_OR_VTT,
  type ScriptLimits,
  type Widths,
} from "./quality-profile.js";
import { rewrapLongLines } from "./quality-wrap.js";

export interface TimedCue {
  start: number;
  end: number;
  text: string;
}

interface MeasuredCue {
  cue: TimedCue;
  next: TimedCue | undefined;
  duration: number;
  widths: Widths;
  blank: boolean;
}

type Breach = Pick<QualityFlag, "value" | "limit">;

const MS_PER_SECOND = 1000;
const oneDecimal = (value: number) => Math.round(value * 10) / 10;
const isBlank = (cue: TimedCue) => isBlankCueText(cue.text, SRT_OR_VTT);

const CHECKS: Record<QualityKind, (cue: MeasuredCue, limits: ScriptLimits) => Breach | null> = {
  cps: ({ duration, widths }, limits) => {
    if (duration <= 0) return null;
    const cps = widths.total / (duration / MS_PER_SECOND);
    return cps > limits.cps ? { value: oneDecimal(cps), limit: limits.cps } : null;
  },
  overlap: ({ cue, next }) => (next && cue.end > next.start ? { value: cue.end - next.start, limit: 0 } : null),
  long_line: ({ widths: { widest } }, limits) => {
    return widest > limits.lineWidth ? { value: widest, limit: limits.lineWidth } : null;
  },
  short: ({ duration }, limits) =>
    duration < limits.minDurationMs ? { value: duration, limit: limits.minDurationMs } : null,
};

const BLANK_CUE_KINDS: ReadonlySet<QualityKind> = new Set(["overlap"]);

/**
 * Each cue's next cue in time: by start, file order breaking a tie. A file
 * need not list its cues in time order, and no fix moves a start.
 */
function nextInTime(cues: readonly TimedCue[]): (TimedCue | undefined)[] {
  const order = cues.map((_, position) => position).sort((a, b) => cues[a].start - cues[b].start || a - b);
  const next: (TimedCue | undefined)[] = [];
  order.forEach((position, rank) => {
    next[position] = rank + 1 < order.length ? cues[order[rank + 1]] : undefined;
  });
  return next;
}

function measure(cues: readonly TimedCue[], limits: ScriptLimits, wrap: boolean): MeasuredCue[] {
  const next = nextInTime(cues);
  const widths = measureTexts(
    cues.map((cue) => cue.text),
    limits,
    wrap,
  );
  return cues.map((cue, position) => ({
    cue,
    next: next[position],
    duration: cue.end - cue.start,
    widths: widths[position],
    blank: isBlank(cue),
  }));
}

function flagsFor(cues: MeasuredCue[], limits: ScriptLimits): QualityFlag[] {
  const flags: QualityFlag[] = [];
  cues.forEach((measured, position) => {
    for (const kind of QUALITY_KINDS) {
      if (measured.blank && !BLANK_CUE_KINDS.has(kind)) continue;
      const breach = CHECKS[kind](measured, limits);
      if (breach) flags.push({ index: position + 1, kind, ...breach });
    }
  });
  return flags;
}

export function checkCues(cues: readonly TimedCue[], language: string): QualityFlag[] {
  const limits = limitsFor(language);
  return flagsFor(measure(cues, limits, false), limits);
}

function fixMeasured(cues: MeasuredCue[], kinds: readonly QualityKind[], limits: ScriptLimits): MeasuredCue[] {
  const overlap = kinds.includes("overlap");
  const rewrap = kinds.includes("long_line");
  const short = kinds.includes("short");
  const cps = kinds.includes("cps");
  return cues.map((measured) => {
    const { cue, next } = measured;
    let { end, text } = cue;
    let { widths, blank } = measured;

    // Only the next start constrains an edit. It never changes, even with several fixes selected.
    if (overlap && next && end > next.start && next.start > cue.start) end = next.start;
    if (rewrap && !blank && widths.widest > limits.lineWidth) {
      text = widths.wrapped ?? rewrapLongLines(text, limits, widths.widest);
      if (text !== cue.text) {
        widths = measureText(text, limits);
        blank = isBlankCueText(text, SRT_OR_VTT);
      }
    }
    if (!blank && (short || cps)) {
      const reading = cps ? Math.ceil((widths.total / limits.cps) * MS_PER_SECOND) : 0;
      const target = Math.min(Math.max(reading, short ? limits.minDurationMs : 0), MAX_DURATION_MS);
      const extended = Math.min(cue.start + target, next?.start ?? Number.POSITIVE_INFINITY);
      if (extended > Math.max(end, cue.start)) end = extended;
    }
    if (end === cue.end && text === cue.text) return measured;
    return { cue: { ...cue, end, text }, next, duration: end - cue.start, widths, blank };
  });
}

export function fixCues(cues: readonly TimedCue[], kinds: readonly QualityKind[], language: string): TimedCue[] {
  const limits = limitsFor(language);
  const measured = measure(cues, limits, kinds.includes("long_line"));
  return fixMeasured(measured, kinds, limits).map(({ cue }) => cue);
}

const flagKey = (flag: QualityFlag) => `${flag.index}:${flag.kind}`;

/** The flags, and per kind how many a Fix of every kind would clear: found by running that fix and checking again. */
export function assessCues(
  cues: readonly TimedCue[],
  language: string,
): { flags: QualityFlag[]; counts: QualityKindCount[] } {
  const limits = limitsFor(language);
  const measured = measure(cues, limits, true);
  const flags = flagsFor(measured, limits);
  if (!flags.length) return { flags, counts: [] };
  const left = new Set(flagsFor(fixMeasured(measured, QUALITY_KINDS, limits), limits).map(flagKey));
  const counts = QUALITY_KINDS.flatMap((kind) => {
    const ofKind = flags.filter((flag) => flag.kind === kind);
    const fixable = ofKind.filter((flag) => !left.has(flagKey(flag))).length;
    return ofKind.length > 0 ? [{ kind, count: ofKind.length, fixable }] : [];
  });
  return { flags, counts };
}
