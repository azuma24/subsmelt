import path from "node:path";
import type { JobRow } from "../db.js";
import { readFinishedOutput, rowText, sourceCues, writeOutputEdits } from "../finished-output.js";
import type { ActiveReviewMode } from "../../shared/review.js";
import { isBlankCueText } from "./cues.js";
import { loadCueProgress, removeCueProgress, saveCueProgress } from "./cue-progress.js";
import type { ReviewLine } from "./review-pass.js";
import { type ReviewReport, type ReviewRun, reviewFixes, runReview, suggestionGuardFor } from "./review-job.js";

/** Review now: what a review run needs besides the lines, which come from the files on disk. */
export interface FinishedReview extends Omit<ReviewRun, "lines" | "progress" | "mode" | "guard"> {
  languages: Omit<Parameters<typeof suggestionGuardFor>[0], "ext" | "sourceTexts">;
}

/** The progress sidecar's work key for Review now, which no translation of the file shares. */
const progressKey = (key: string) => `review:${key}`;

/**
 * Reviews a finished translation as it is on disk, each line beside its source.
 * Fix mode writes its corrections in one write, each only while its line still
 * reads what the review read; flag mode never writes the file.
 */
export async function reviewFinishedOutput(
  job: Pick<JobRow, "srt_path" | "output_path">,
  mode: ActiveReviewMode,
  run: FinishedReview,
): Promise<ReviewReport> {
  const lines = finishedLines(job);
  const { output_path: outputPath } = job;
  const { languages, ...rest } = run;
  const report = await runReview({
    ...rest,
    mode,
    lines,
    guard: suggestionGuardFor({
      ...languages,
      ext: path.extname(outputPath).slice(1).toLowerCase(),
      sourceTexts: lines.map((line) => line.source.replace(/\n/g, " ").trim()),
    }),
    progress: {
      load: (key) => {
        const saved = loadCueProgress(outputPath, progressKey(key)).review;
        return saved?.key === key ? saved : { done: 0, flags: [] };
      },
      save: (key, done) => saveCueProgress(outputPath, progressKey(key), new Map(), [], [], { key, ...done }),
    },
  });
  const fixes = reviewFixes(report.flags).map((flag) => ({
    index: flag.index,
    text: flag.suggestion,
    expected: flag.translation,
  }));
  const { changed } = writeOutputEdits(job, fixes, true);
  removeCueProgress(outputPath);
  if (changed.length === 0) return report;
  const unwritten = new Set(changed.map((edit) => edit.index));
  return {
    ...report,
    flags: report.flags.map((flag) => (unwritten.has(flag.index) ? { ...flag, applied: false } : flag)),
  };
}

/** Each source line beside the line the output holds for it, as the preview pairs them. */
function finishedLines(job: Pick<JobRow, "srt_path" | "output_path">): ReviewLine[] {
  const sourceExt = path.extname(job.srt_path).slice(1).toLowerCase();
  const output = readFinishedOutput(job, true);
  return sourceCues(job).map((cue, i) => {
    const text = String(cue?.data?.text ?? "");
    return {
      source: isBlankCueText(text, sourceExt) ? "" : text,
      translation: rowText(output, i + 1),
      keptSource: false,
    };
  });
}
