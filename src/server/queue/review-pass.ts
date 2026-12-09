import { logger } from "../logger.js";
import { saveJobReview } from "../review-flags.js";
import type { ReviewRefusal } from "../../shared/review.js";
import type { ReviewReport } from "../translator/review-job.js";

const SKIP_REASONS: Record<ReviewRefusal, string> = {
  no_answer: "the LLM gave no usable answer",
  unreachable: "the LLM could not be reached",
  too_long: "a request does not fit the model's context window",
  out_of_time: "the review ran out of time",
  source_changed: "the source subtitle changed since this translation",
};

export function recordJobReview(jobId: number, srtName: string, review: ReviewReport): void {
  saveJobReview(jobId, review, review.unread);
  const { outcome, flags, rejected } = review;
  const corrected = flags.filter((flag) => flag.applied).length;
  let message: string;
  if (outcome.status === "skipped") {
    message = `Review skipped for ${srtName}: ${SKIP_REASONS[outcome.reason]}, so the translation stays as it is`;
  } else {
    message = `Review flagged ${flags.length} line(s) in ${srtName}`;
    if (outcome.mode === "fix") message += `, ${corrected} corrected`;
    if (rejected > 0) message += ` (${rejected} reply entr${rejected === 1 ? "y" : "ies"} dropped)`;
    const { gap } = outcome;
    if (gap) message += `; ${gap.lines} of ${gap.of} lines could not be reviewed: ${SKIP_REASONS[gap.reason]}`;
  }
  logger.info("translate", message, jobId, { stage: "review", ...outcome, flagged: flags.length, corrected });
}
