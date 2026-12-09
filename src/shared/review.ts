export const REVIEW_MODES = ["off", "flag", "fix"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];
export type ActiveReviewMode = Exclude<ReviewMode, "off">;
/** The review mode a setting holds; anything else reads as off. */
export const reviewModeOf = (value: unknown): ReviewMode => REVIEW_MODES.find((mode) => mode === value) ?? "off";

export const REVIEW_ISSUES = ["meaning", "omission", "addition", "name_or_number", "untranslated", "other"] as const;
export type ReviewIssue = (typeof REVIEW_ISSUES)[number];

export interface ReviewFlag {
  index: number;
  issue: ReviewIssue;
  note: string;
  suggestion?: string;
  translation: string;
  applied: boolean;
}

/**
 * Why lines went unreviewed: no usable answer, no connection reachable, a
 * request too long for the model's window, or the review's time ran out.
 */
export const REVIEW_SKIPS = ["no_answer", "unreachable", "too_long", "out_of_time"] as const;
export type ReviewSkip = (typeof REVIEW_SKIPS)[number];

/** Lines the review could not check, of all the lines it should have, and why the last of them could not be. */
export interface ReviewGap {
  lines: number;
  of: number;
  reason: ReviewSkip;
}

/** Why a whole review gave nothing: a ReviewSkip, or a source that is no longer the file the translation was made from. */
export const REVIEW_REFUSALS = [...REVIEW_SKIPS, "source_changed"] as const;
export type ReviewRefusal = (typeof REVIEW_REFUSALS)[number];

/** Lines a review went past without reading them, as offsets into the file's lines: from, and up to but not including. */
export type UnreadLines = readonly (readonly [from: number, to: number])[];

export type ReviewOutcome =
  | {
      status: "reviewed";
      mode: ActiveReviewMode;
      gap?: ReviewGap;
      /** Why a later review of the same translation gave nothing, which left this one standing. */
      retry?: ReviewRefusal;
    }
  | { status: "skipped"; reason: ReviewRefusal };

/** What one review found, before the owner acts on any of it. */
export interface ReviewResult {
  outcome: ReviewOutcome;
  flags: ReviewFlag[];
}

/** A flag as the job keeps it: the owner may dismiss one they judge wrong, and take that back. */
export interface JobReviewFlag extends ReviewFlag {
  dismissed: boolean;
}

/** A job's last review as it stands now. */
export interface JobReview {
  outcome: ReviewOutcome;
  flags: JobReviewFlag[];
}

/** A flag that still waits for the owner: its line holds neither its suggestion nor a dismissal. */
export const isOpenReviewFlag = (flag: JobReviewFlag): boolean => !flag.applied && !flag.dismissed;

/** An open flag whose suggestion Apply can write: the line still reads what the review read. */
export const offersSuggestion = (flag: JobReviewFlag, current: string): boolean =>
  isOpenReviewFlag(flag) && flag.suggestion !== undefined && current.trim() === flag.translation.trim();

/** The output formats the review reads and writes. */
export const REVIEWABLE_FORMATS = ["srt", "vtt", "ass", "ssa"] as const;

export const isReviewableOutput = (outputPath: string): boolean =>
  (REVIEWABLE_FORMATS as readonly string[]).includes(outputPath.split(".").pop()?.toLowerCase() ?? "");

export const isActiveReviewMode = (value: unknown): value is ActiveReviewMode => value === "flag" || value === "fix";

/** The mode Review now offers: the setting's, or flag when the setting is off, so it never writes unasked. */
export const reviewNowMode = (setting: ReviewMode): ActiveReviewMode => (setting === "off" ? "flag" : setting);

/** Why Apply all left a suggestion out: its line changed since the review, or the guard refuses it now. */
export const APPLY_SKIPS = ["changed", "unsafe"] as const;
export type ApplySkip = (typeof APPLY_SKIPS)[number];

export interface ApplyAllResult {
  applied: number[];
  skipped: { index: number; reason: ApplySkip }[];
}

export const isReviewIssue = (value: unknown): value is ReviewIssue =>
  (REVIEW_ISSUES as readonly unknown[]).includes(value);

export function parseReviewOutcome(raw: string | null | undefined): ReviewOutcome | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Record<string, unknown>>;
    if (value.status === "reviewed" && isActiveReviewMode(value.mode)) {
      const gap = parseGap(value.gap);
      const retry = parseRefusal(value.retry);
      return { status: "reviewed", mode: value.mode, ...(gap && { gap }), ...(retry && { retry }) };
    }
    const reason = parseRefusal(value.reason);
    if (value.status === "skipped" && reason) return { status: "skipped", reason };
  } catch {}
  return null;
}

const parseSkip = (value: unknown): ReviewSkip | undefined => REVIEW_SKIPS.find((skip) => skip === value);
const parseRefusal = (value: unknown): ReviewRefusal | undefined => REVIEW_REFUSALS.find((skip) => skip === value);
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseGap(raw: unknown): ReviewGap | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { lines, of, reason } = raw as Partial<Record<string, unknown>>;
  const skip = parseSkip(reason);
  return isCount(lines) && isCount(of) && skip && lines > 0 ? { lines, of, reason: skip } : undefined;
}

export interface ReviewIssueCount {
  issue: ReviewIssue;
  count: number;
}

export interface ReviewFlagCounts {
  /** Flags by issue, dismissed ones left out. */
  counts: ReviewIssueCount[];
  /** Flags not dismissed. */
  flagged: number;
  applied: number;
  /** Flags that still wait for the owner (see isOpenReviewFlag). */
  open: number;
}

export function countReviewFlags(flags: readonly JobReviewFlag[]): ReviewFlagCounts {
  const kept = flags.filter((flag) => !flag.dismissed);
  const counts = REVIEW_ISSUES.map((issue) => ({ issue, count: kept.filter((flag) => flag.issue === issue).length }));
  return {
    counts: counts.filter((entry) => entry.count > 0),
    flagged: kept.length,
    applied: kept.filter((flag) => flag.applied).length,
    open: kept.filter(isOpenReviewFlag).length,
  };
}
