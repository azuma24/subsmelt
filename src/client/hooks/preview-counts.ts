import { type QualityTally, tallyOf } from "../../shared/quality";
import { countReviewFlags } from "../../shared/review";
import type { JobPreview, JobsResponse } from "../types";

const sameTally = (a: QualityTally | null, b: QualityTally | null) =>
  a === b || (a !== null && b !== null && a.flagged === b.flagged && a.fixable === b.fixable);

/**
 * The jobs list with job `jobId` counted as its preview just found it, so a
 * Library row shows at once what an Apply, a Dismiss, an edit or a Fix
 * changed. Only what the preview read changes; the same object when nothing
 * does, so a preview polled while open does not redraw the Library.
 */
export function withPreviewCounts(
  list: JobsResponse | undefined,
  jobId: number,
  preview: JobPreview,
): JobsResponse | undefined {
  const job = list?.jobs.find((each) => each.id === jobId);
  if (!list || !job) return list;
  const { review, quality } = preview;
  const open = review ? countReviewFlags(review.flags).open : job.open_review_flags;
  const tally = quality ? (quality.status === "checked" ? tallyOf(quality.counts) : null) : job.quality_tally;
  if (open === job.open_review_flags && sameTally(tally, job.quality_tally)) return list;
  const counted = { ...job, open_review_flags: open, quality_tally: tally };
  return { ...list, jobs: list.jobs.map((each) => (each === job ? counted : each)) };
}
