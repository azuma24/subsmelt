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

export const REVIEW_SKIPS = ["no_answer"] as const;
export type ReviewSkip = (typeof REVIEW_SKIPS)[number];

export type ReviewOutcome = { status: "reviewed"; mode: ActiveReviewMode } | { status: "skipped"; reason: ReviewSkip };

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
    if (value.status === "reviewed" && (value.mode === "flag" || value.mode === "fix"))
      return { status: "reviewed", mode: value.mode };
    const reason = REVIEW_SKIPS.find((skip) => skip === value.reason);
    if (value.status === "skipped" && reason) return { status: "skipped", reason };
  } catch {}
  return null;
}

export interface ReviewIssueCount {
  issue: ReviewIssue;
  count: number;
}

export function countReviewFlags(flags: readonly ReviewFlag[]): { counts: ReviewIssueCount[]; applied: number } {
  const counts = REVIEW_ISSUES.map((issue) => ({ issue, count: flags.filter((flag) => flag.issue === issue).length }));
  return { counts: counts.filter((entry) => entry.count > 0), applied: flags.filter((flag) => flag.applied).length };
}
