export const REVIEW_MODES = ["off", "flag", "fix"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];
export type ActiveReviewMode = Exclude<ReviewMode, "off">;

/**
 * What a flagged line gets wrong. `meaning` covers a translation that says
 * something else, a wrong speaker, gender or tense included; `untranslated`
 * is a line left in the wrong language.
 */
export const REVIEW_ISSUES = ["meaning", "omission", "addition", "name_or_number", "untranslated", "other"] as const;
export type ReviewIssue = (typeof REVIEW_ISSUES)[number];

/** One line the review flagged. A line has at most one flag. */
export interface ReviewFlag {
  /** The cue's 1-based number, as the preview rows and PUT /api/jobs/:id/cues count it. */
  index: number;
  issue: ReviewIssue;
  note: string;
  /** The model's corrected translation of the line, when it gave one. */
  suggestion?: string;
  /** The translated line as the review read it: in fix mode, the text a correction replaced. */
  translation: string;
  /** The line holds the suggestion, written by the fix mode, by Apply in the preview, or by a manual edit. */
  applied: boolean;
}

export const REVIEW_SKIPS = ["no_answer"] as const;
export type ReviewSkip = (typeof REVIEW_SKIPS)[number];

/** What the last run's review did, kept on the job row as JSON. Null when the review did not run. */
export type ReviewOutcome = { status: "reviewed"; mode: ActiveReviewMode } | { status: "skipped"; reason: ReviewSkip };

/** The `review` field of GET /api/jobs/:id/preview: present only for a job whose last run reviewed its output. */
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

/** Flags per issue, in REVIEW_ISSUES order and only the issues that occur, and how many lines hold their suggestion. */
export function countReviewFlags(flags: readonly ReviewFlag[]): { counts: ReviewIssueCount[]; applied: number } {
  const counts = REVIEW_ISSUES.map((issue) => ({ issue, count: flags.filter((flag) => flag.issue === issue).length }));
  return { counts: counts.filter((entry) => entry.count > 0), applied: flags.filter((flag) => flag.applied).length };
}
