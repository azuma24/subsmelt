import path from "node:path";
import { defaultSetting } from "../config.js";
import { correctionsForFile } from "../corrections.js";
import { endJobReview, returnJobToQueue } from "../db.js";
import { DependencyUnavailableError } from "../dependency-unavailable.js";
import { fileLangCodes } from "../language-codes.js";
import { logger } from "../logger.js";
import { broadcast } from "../sse.js";
import { correctionGlossaryTerms } from "../../shared/corrections.js";
import type { ReviewState } from "../../shared/jobs.js";
import type { ActiveReviewMode, ReviewRefusal } from "../../shared/review.js";
import { removeCueProgress } from "../translator/cue-progress.js";
import { savedTranslationContext } from "../translator/job-context.js";
import type { AskLlm } from "../translator/json-ask.js";
import { type ReviewReport, reviewContextFor } from "../translator/review-job.js";
import { reviewFinishedOutput } from "../translator/review-output.js";
import { recordJobReview } from "./review-pass.js";
import type { JobContext, JobEnd, JobPlan } from "./run-job.js";
import { isJobCancelled, setJobReviewing } from "./state.js";

/**
 * Review now: the review alone, on the translation on disk, with the notes and
 * glossary the file was translated with. A review that could reach no
 * connection at all waits for one, as a translation does.
 */
export async function reviewFinishedJob(
  ctx: JobContext,
  plan: JobPlan,
  mode: ActiveReviewMode,
  llm: AskLlm,
  contextTokens: number | undefined,
): Promise<ReviewReport> {
  const { job, typed } = ctx;
  const sourceLang = ctx.task?.source_lang || "Automatic";
  const lang = ctx.targetLang || "English";
  const context = savedTranslationContext(
    {
      srtPath: job.srt_path,
      additional: plan.translation.options.additional,
      seriesMemory: typed.series_memory,
      pinnedTerms: correctionGlossaryTerms(correctionsForFile(job.srt_path, "source")),
    },
    job.analysis_context ?? "",
  );
  const instructions = plan.prompt === defaultSetting("prompt") ? undefined : plan.prompt;
  logger.info("translate", `Reviewing ${path.basename(job.output_path)} as it is on disk (${mode} mode)`, job.id, {
    stage: "review",
  });
  const report = await reviewFinishedOutput(job, mode, {
    context: reviewContextFor(
      { sourceLang, lang, reviewInstructions: instructions, reviewContextTokens: contextTokens },
      context,
    ),
    llm,
    languages: {
      sourceLang,
      lang,
      outputCorrections: correctionsForFile(
        job.output_path,
        "output",
        ctx.task ? fileLangCodes(ctx.task) : [ctx.langCode],
      ),
    },
    onPhase: (running) => setJobReviewing(job.id, running),
  });
  if (report.outcome.status === "skipped" && report.outcome.reason === "unreachable") {
    throw new DependencyUnavailableError("No LLM connection could be reached to review the translation");
  }
  return report;
}

/** How a review asked for by hand ended, for the UI to say so: with the file's name and, when it gave nothing, why. */
export type ReviewEnd =
  | { result: "reviewed" | "failed"; file: string }
  | { result: "skipped"; file: string; reason: ReviewRefusal };

/** Tells the UI where a job's review asked for by hand stands: waiting, running, or over (null). */
export function announceReview(jobId: number, state: ReviewState | null, end?: ReviewEnd): void {
  broadcast("job:review", { jobId, state, ...end });
}

/** Records what the review found; the job asks for no review any more. */
export function settleReview(ctx: JobContext, report: ReviewReport): void {
  const { job, srtName } = ctx;
  if (isJobCancelled(job.id)) throw new Error("JOB_CANCELLED");
  recordJobReview(job.id, srtName, report);
  endJobReview(job.id);
  const file = path.basename(job.output_path);
  const { outcome } = report;
  announceReview(
    job.id,
    null,
    outcome.status === "skipped" ? { result: "skipped", file, reason: outcome.reason } : { result: "reviewed", file },
  );
}

/** Sends a review a stop or an outage interrupted back to wait, with the lines it read kept for its next run. */
export function pauseReview(ctx: JobContext, why: string): JobEnd {
  const { job, srtName } = ctx;
  returnJobToQueue(job.id);
  logger.info("queue", `Review of ${srtName} interrupted by ${why}: it waits to go on`, job.id, { stage: "review" });
  announceReview(job.id, "queued");
  return "stopped";
}

/** Why a review ended with nothing recorded: the person cancelled it, or it failed with this message. */
export type ReviewAbandoned = { cancelled: true } | { error: string };

/** Ends a review that will not finish: its file and earlier review stay as they were, and nothing is left to resume. */
export function abandonReview(ctx: JobContext, cause: ReviewAbandoned): JobEnd {
  const why = "error" in cause ? cause.error : "it was cancelled";
  const { job, srtName } = ctx;
  endJobReview(job.id);
  removeCueProgress(job.output_path);
  logger.warn(
    "translate",
    `Review of ${srtName} ended without a result: ${why}. The translation and its earlier review stay as they were`,
    job.id,
    { stage: "review" },
  );
  announceReview(
    job.id,
    null,
    "error" in cause ? { result: "failed", file: path.basename(job.output_path) } : undefined,
  );
  return "settled";
}
