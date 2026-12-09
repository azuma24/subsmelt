import db, { type JobRow } from "./db.js";
import {
  isReviewIssue,
  type JobReview,
  type JobReviewFlag,
  parseReviewOutcome,
  type ReviewOutcome,
  type ReviewResult,
  type UnreadLines,
} from "../shared/review.js";

interface FlagRow {
  cue_index: number;
  issue: string;
  note: string;
  suggestion: string | null;
  translation: string;
  applied: number;
  dismissed: number;
}

/**
 * Records a review of the job. It replaces the earlier review only where it
 * read the lines: one that gave nothing leaves the earlier review standing and
 * notes on it why, and one that read part of the file keeps the earlier flags,
 * dismissed or not, on the lines in `unread`. New flags start undismissed.
 */
export function saveJobReview(jobId: number, review: ReviewResult, unread: UnreadLines = []): void {
  const stored = db.prepare("SELECT review_pass FROM jobs WHERE id = ?").pluck().get(jobId) as
    | string
    | null
    | undefined;
  const earlier = parseReviewOutcome(stored);
  const setOutcome = db.prepare("UPDATE jobs SET review_pass = ? WHERE id = ?");
  if (review.outcome.status === "skipped" && earlier?.status === "reviewed") {
    setOutcome.run(JSON.stringify({ ...earlier, retry: review.outcome.reason } satisfies ReviewOutcome), jobId);
    return;
  }
  const insert = db.prepare(
    "INSERT OR REPLACE INTO job_review_flags (job_id, cue_index, issue, note, suggestion, translation, applied) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const flagged = db.prepare("SELECT cue_index FROM job_review_flags WHERE job_id = ?").pluck();
  const remove = db.prepare("DELETE FROM job_review_flags WHERE job_id = ? AND cue_index = ?");
  const wasRead = (index: number) => !unread.some(([from, to]) => index > from && index <= to);
  db.transaction(() => {
    for (const index of flagged.all(jobId) as number[]) if (wasRead(index)) remove.run(jobId, index);
    for (const flag of review.flags) {
      insert.run(
        jobId,
        flag.index,
        flag.issue,
        flag.note,
        flag.suggestion ?? null,
        flag.translation,
        flag.applied ? 1 : 0,
      );
    }
    setOutcome.run(JSON.stringify(review.outcome), jobId);
  })();
}

const FLAG_COLUMNS = "cue_index, issue, note, suggestion, translation, applied, dismissed";

export function jobReview(job: Pick<JobRow, "id" | "review_pass">): JobReview | undefined {
  const outcome: ReviewOutcome | null = parseReviewOutcome(job.review_pass);
  if (!outcome) return undefined;
  if (outcome.status !== "reviewed") return { outcome, flags: [] };
  const rows = db
    .prepare(`SELECT ${FLAG_COLUMNS} FROM job_review_flags WHERE job_id = ? ORDER BY cue_index`)
    .all(job.id) as FlagRow[];
  return { outcome, flags: rows.flatMap(toFlag) };
}

/** The flag the job's last review left on one line, if any. */
export function jobReviewFlag(jobId: number, index: number): JobReviewFlag | undefined {
  const row = db
    .prepare(`SELECT ${FLAG_COLUMNS} FROM job_review_flags WHERE job_id = ? AND cue_index = ?`)
    .get(jobId, index) as FlagRow | undefined;
  return row && toFlag(row)[0];
}

function toFlag(row: FlagRow): JobReviewFlag[] {
  if (!isReviewIssue(row.issue)) return [];
  return [
    {
      index: row.cue_index,
      issue: row.issue,
      note: row.note,
      ...(row.suggestion !== null && { suggestion: row.suggestion }),
      translation: row.translation,
      applied: row.applied === 1,
      dismissed: row.dismissed === 1,
    },
  ];
}

export function markReviewEdits(jobId: number, edits: readonly { index: number; text: string }[]): void {
  const mark = db.prepare(
    "UPDATE job_review_flags SET applied = (suggestion IS NOT NULL AND suggestion = ?) WHERE job_id = ? AND cue_index = ?",
  );
  db.transaction(() => {
    for (const edit of edits) mark.run(edit.text, jobId, edit.index);
  })();
}

/** Dismisses one flag, or takes the dismissal back. False when the line has no flag. */
export function setReviewFlagDismissed(jobId: number, index: number, dismissed: boolean): boolean {
  return (
    db
      .prepare("UPDATE job_review_flags SET dismissed = ? WHERE job_id = ? AND cue_index = ?")
      .run(dismissed ? 1 : 0, jobId, index).changes === 1
  );
}
