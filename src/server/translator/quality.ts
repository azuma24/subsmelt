import { QUALITY_KINDS, type QualityFlag, type QualityKind, type QualityKindCount } from "../../shared/quality.js";
import { isBlankCueText } from "./cues.js";
import { limitsFor, lineWidths, MAX_DURATION_MS, SRT_OR_VTT, type ScriptLimits } from "./quality-profile.js";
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
  lines: number[];
}

type Breach = Pick<QualityFlag, "value" | "limit">;

const MS_PER_SECOND = 1000;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const oneDecimal = (value: number) => Math.round(value * 10) / 10;
const isBlank = (cue: TimedCue) => isBlankCueText(cue.text, SRT_OR_VTT);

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

export function checkCues(cues: readonly TimedCue[], language: string): QualityFlag[] {
  const limits = limitsFor(language);
  const next = nextInTime(cues);
  return cues.flatMap((cue, position) => {
    const measured = {
      cue,
      next: next[position],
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

const NEEDED_MS: Partial<Record<QualityKind, (cue: TimedCue, limits: ScriptLimits) => number>> = {
  short: (_cue, limits) => limits.minDurationMs,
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

const extendIntoFreeTime: Fix = (cue, next, kinds, limits) => {
  if (isBlank(cue)) return cue;
  const needed = [...kinds].map((kind) => NEEDED_MS[kind]?.(cue, limits) ?? 0);
  const target = Math.min(Math.max(...needed), MAX_DURATION_MS);
  const end = Math.min(cue.start + target, next?.start ?? Number.POSITIVE_INFINITY);
  return end > Math.max(cue.end, cue.start) ? { ...cue, end } : cue;
};

const FIXES: ReadonlyArray<{ kinds: readonly QualityKind[]; fix: Fix }> = [
  { kinds: ["overlap"], fix: endBeforeNext },
  { kinds: ["long_line"], fix: rewrap },
  { kinds: ["short", "cps"], fix: extendIntoFreeTime },
];

export function fixCues(cues: readonly TimedCue[], kinds: readonly QualityKind[], language: string): TimedCue[] {
  const selected: ReadonlySet<QualityKind> = new Set(kinds);
  const limits = limitsFor(language);
  return FIXES.filter((entry) => entry.kinds.some((kind) => selected.has(kind))).reduce<TimedCue[]>(
    (current, { fix }) => {
      const next = nextInTime(current);
      return current.map((cue, position) => fix(cue, next[position], selected, limits));
    },
    [...cues],
  );
}

const flagKey = (flag: QualityFlag) => `${flag.index}:${flag.kind}`;

/** The flags, and per kind how many a Fix of every kind would clear: found by running that fix and checking again. */
export function assessCues(
  cues: readonly TimedCue[],
  language: string,
): { flags: QualityFlag[]; counts: QualityKindCount[] } {
  const flags = checkCues(cues, language);
  const left = new Set(checkCues(fixCues(cues, QUALITY_KINDS, language), language).map(flagKey));
  const counts = QUALITY_KINDS.flatMap((kind) => {
    const ofKind = flags.filter((flag) => flag.kind === kind);
    const fixable = ofKind.filter((flag) => !left.has(flagKey(flag))).length;
    return ofKind.length > 0 ? [{ kind, count: ofKind.length, fixable }] : [];
  });
  return { flags, counts };
}
