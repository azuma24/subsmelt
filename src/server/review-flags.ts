import db, { type JobRow } from "./db.js";
import {
  isReviewIssue,
  type JobReview,
  parseReviewOutcome,
  type ReviewFlag,
  type ReviewOutcome,
} from "../shared/review.js";

interface FlagRow {
  cue_index: number;
  issue: string;
  note: string;
  suggestion: string | null;
  translation: string;
  applied: number;
}

/**
 * Records what a finished run's review did: the outcome on the job row and its
 * flags in job_review_flags, replacing any earlier run's. The claim of a run
 * clears both; a reset clears the outcome, which hides the rows until the claim.
 */
export function saveJobReview(jobId: number, review: JobReview): void {
  const insert = db.prepare(
    "INSERT INTO job_review_flags (job_id, cue_index, issue, note, suggestion, translation, applied) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    db.prepare("DELETE FROM job_review_flags WHERE job_id = ?").run(jobId);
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
    db.prepare("UPDATE jobs SET review_pass = ? WHERE id = ?").run(JSON.stringify(review.outcome), jobId);
  })();
}

/** The job's review for the preview, from its row and one query; undefined when its last run did not review. */
export function jobReview(job: Pick<JobRow, "id" | "review_pass">): JobReview | undefined {
  const outcome: ReviewOutcome | null = parseReviewOutcome(job.review_pass);
  if (!outcome) return undefined;
  if (outcome.status !== "reviewed") return { outcome, flags: [] };
  const rows = db
    .prepare(
      "SELECT cue_index, issue, note, suggestion, translation, applied FROM job_review_flags WHERE job_id = ? ORDER BY cue_index",
    )
    .all(job.id) as FlagRow[];
  return { outcome, flags: rows.flatMap(toFlag) };
}

function toFlag(row: FlagRow): ReviewFlag[] {
  if (!isReviewIssue(row.issue)) return [];
  return [
    {
      index: row.cue_index,
      issue: row.issue,
      note: row.note,
      ...(row.suggestion !== null && { suggestion: row.suggestion }),
      translation: row.translation,
      applied: row.applied === 1,
    },
  ];
}

/**
 * After a manual edit of the output: a flag is applied exactly when its line
 * now holds its suggestion. `edits` use the preview's 1-based cue numbers.
 */
export function markReviewEdits(jobId: number, edits: readonly { index: number; text: string }[]): void {
  const mark = db.prepare(
    "UPDATE job_review_flags SET applied = (suggestion IS NOT NULL AND suggestion = ?) WHERE job_id = ? AND cue_index = ?",
  );
  db.transaction(() => {
    for (const edit of edits) mark.run(edit.text, jobId, edit.index);
  })();
}
