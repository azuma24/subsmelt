import type { JobRow } from "../db.js";
import { type FinishedOutput, readFinishedOutput, rowText, writeOutputEdits } from "../finished-output.js";
import type { ActiveReviewMode } from "../../shared/review.js";
import type { SubtitleCue } from "./convert.js";
import { isBlankCueText, outputFollowsSource } from "./cues.js";
import { loadCueProgress, removeCueProgress, saveCueProgress } from "./cue-progress.js";
import type { ReviewLine } from "./review-pass.js";
import { sourceCueDigest } from "./work-key.js";
import {
  type ReviewReport,
  type ReviewRun,
  refusedReview,
  reviewFixes,
  runReview,
  suggestionGuardFor,
} from "./review-job.js";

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
  job: Pick<JobRow, "id" | "task_id" | "srt_path" | "output_path" | "source_digest">,
  mode: ActiveReviewMode,
  run: FinishedReview,
): Promise<ReviewReport> {
  const { output_path: outputPath } = job;
  const output = readFinishedOutput(job, true);
  const { source } = output;
  if (!source || !outputFollowsSource(source, output)) return refusedReview("source_changed");
  // A text-only source edit preserves every timestamp. Older jobs have no digest until retranslated.
  const digest = sourceCueDigest(source.cues);
  if (job.source_digest && job.source_digest !== digest) return refusedReview("source_changed");
  const lines = finishedLines(source, output);
  const { languages, ...rest } = run;
  const report = await runReview({
    ...rest,
    mode,
    lines,
    guard: suggestionGuardFor({
      ...languages,
      ext: output.ext,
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
  const current = readFinishedOutput(job, true);
  if (
    !current.source ||
    sourceCueDigest(current.source.cues) !== digest ||
    !outputFollowsSource(current.source, current)
  ) {
    removeCueProgress(outputPath);
    return refusedReview("source_changed");
  }
  const { changed } = writeOutputEdits(job, fixes, current);
  removeCueProgress(outputPath);
  if (changed.length === 0) return report;
  const unwritten = new Set(changed.map((edit) => edit.index));
  return {
    ...report,
    flags: report.flags.map((flag) => (unwritten.has(flag.index) ? { ...flag, applied: false } : flag)),
  };
}

/** Each source line beside the line the output holds for it, as the preview pairs them. */
function finishedLines(source: { ext: string; cues: SubtitleCue[] }, output: FinishedOutput): ReviewLine[] {
  return source.cues.map((cue, i) => {
    const text = String(cue?.data?.text ?? "");
    return {
      source: isBlankCueText(text, source.ext) ? "" : text,
      translation: rowText(output, i + 1),
      keptSource: false,
    };
  });
}
