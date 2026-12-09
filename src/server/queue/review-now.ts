import path from "node:path";
import { defaultSetting } from "../config.js";
import { correctionsForFile } from "../corrections.js";
import { endJobReview } from "../db.js";
import { DependencyUnavailableError } from "../dependency-unavailable.js";
import { fileLangCodes } from "../language-codes.js";
import { logger } from "../logger.js";
import { broadcast } from "../sse.js";
import { correctionGlossaryTerms } from "../../shared/corrections.js";
import type { ActiveReviewMode } from "../../shared/review.js";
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

/** Records the review in place of the job's earlier one; the job is done again, as its translation is. */
export function settleReview(ctx: JobContext, report: ReviewReport): void {
  const { job, srtName, langCode } = ctx;
  if (isJobCancelled(job.id)) throw new Error("JOB_CANCELLED");
  recordJobReview(job.id, srtName, report);
  endJobReview(job.id);
  broadcast("job:done", { jobId: job.id, srtName, langCode });
}

/** Ends a review that will not finish: the job is done again, its file and earlier review as they were. */
export function abandonReview(ctx: JobContext, why: string): JobEnd {
  const { job, srtName, langCode } = ctx;
  endJobReview(job.id);
  logger.warn(
    "translate",
    `Review of ${srtName} ended without a result: ${why}. The translation and its earlier review stay as they were`,
    job.id,
    { stage: "review" },
  );
  broadcast("job:done", { jobId: job.id, srtName, langCode });
  return "settled";
}
