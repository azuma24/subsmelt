export const REVIEW_MODES = ["off", "flag", "fix"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];
export type ActiveReviewMode = Exclude<ReviewMode, "off">;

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

export type ReviewOutcome =
  | { status: "reviewed"; mode: ActiveReviewMode; gap?: ReviewGap }
  | { status: "skipped"; reason: ReviewSkip };

export interface JobReview {
  outcome: ReviewOutcome;
  flags: ReviewFlag[];
}

export const isReviewIssue = (value: unknown): value is ReviewIssue =>
  (REVIEW_ISSUES as readonly unknown[]).includes(value);

export function parseReviewOutcome(raw: string | null | undefined): ReviewOutcome | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Record<string, unknown>>;
    if (value.status === "reviewed" && (value.mode === "flag" || value.mode === "fix")) {
      const gap = parseGap(value.gap);
      return { status: "reviewed", mode: value.mode, ...(gap && { gap }) };
    }
    const reason = parseSkip(value.reason);
    if (value.status === "skipped" && reason) return { status: "skipped", reason };
  } catch {}
  return null;
}

const parseSkip = (value: unknown): ReviewSkip | undefined => REVIEW_SKIPS.find((skip) => skip === value);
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

export function countReviewFlags(flags: readonly ReviewFlag[]): { counts: ReviewIssueCount[]; applied: number } {
  const counts = REVIEW_ISSUES.map((issue) => ({ issue, count: flags.filter((flag) => flag.issue === issue).length }));
  return { counts: counts.filter((entry) => entry.count > 0), applied: flags.filter((flag) => flag.applied).length };
}
