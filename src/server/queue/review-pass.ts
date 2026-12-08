import { logger } from "../logger.js";
import { saveJobReview } from "../review-flags.js";
import type { ReviewReport } from "../translator/review-job.js";

/** Keeps what the finished run's review did for the job details, and logs it in one line. */
export function recordJobReview(jobId: number, srtName: string, review: ReviewReport): void {
  saveJobReview(jobId, review);
  const { outcome, flags, rejected } = review;
  const corrected = flags.filter((flag) => flag.applied).length;
  let message: string;
  if (outcome.status === "skipped") {
    message = `Review skipped for ${srtName}: the LLM gave no usable answer, so the translation stays as it is`;
  } else {
    message = `Review flagged ${flags.length} line(s) in ${srtName}`;
    if (outcome.mode === "fix") message += `, ${corrected} corrected`;
    if (rejected > 0) message += ` (${rejected} reply entr${rejected === 1 ? "y" : "ies"} dropped)`;
  }
  logger.info("translate", message, jobId, { stage: "review", ...outcome, flagged: flags.length, corrected });
}
