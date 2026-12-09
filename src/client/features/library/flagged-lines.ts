import type { JobReviewFlag } from "../../../shared/review";
import type { PreviewLine } from "../../types";

/** The preview lines with a review flag the preview counts, or a quality flag: what "flagged only" shows. */
export function flaggedLineIndexes(
  lines: readonly PreviewLine[],
  reviewFlags: ReadonlyMap<number, JobReviewFlag>,
): ReadonlySet<number> {
  return new Set(
    lines.filter((line) => reviewFlags.has(line.index) || (line.flags?.length ?? 0) > 0).map((line) => line.index),
  );
}
