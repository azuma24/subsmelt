import { reviewModeOf } from "../../../shared/review";
import { str } from "../../lib/settings-value";
import type { Job } from "../../types";

/** What a finished translation has for someone to look at: review flags still open, and quality flags. */
export interface FlagCounts {
  review: number;
  quality: number;
}

/** The finished translation's flags; null when it has none, or is no finished translation. */
export function jobFlagCounts(job: Job | undefined): FlagCounts | null {
  if (job?.status !== "done") return null;
  const counts = { review: job.open_review_flags, quality: job.quality_tally?.flagged ?? 0 };
  return counts.review + counts.quality > 0 ? counts : null;
}

/** Neither the quality checks nor the review would flag a new translation; false until the settings are known. */
export const flagChecksOff = (settings: Record<string, unknown> | undefined): boolean =>
  settings !== undefined && str(settings.quality_checks) !== "1" && reviewModeOf(settings.review_pass) === "off";
