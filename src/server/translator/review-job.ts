import { errorMessage } from "../errors.js";
import { languageKey } from "../youtube/subtitle-routes.js";
import { splitChecked } from "../../shared/corrections.js";
import type { JobReview } from "../../shared/review.js";
import { controlledAbortError, REQUEST_TIMEOUT_MS } from "./ai-client.js";
import type { TranslationContext } from "./job-context.js";
import { type AskLlm, createJsonAsk } from "./json-ask.js";
import { isAutomaticSourceLanguage } from "./prompt.js";
import {
  proposeReview,
  REVIEW_REQUEST,
  type ReviewContext,
  type ReviewLine,
  type ReviewProgress,
  type ReviewProposal,
  reviewKey,
  reviewTimeLimitMs,
  type SuggestionGuard,
  settleSuggestions,
} from "./review-pass.js";
import type { CueSources } from "./subtitle-translation.js";
import type { TranslationJob } from "./translation-job.js";
import { untranslatedLineCheck } from "./untranslated-line.js";

export interface ReviewReport extends JobReview {
  rejected: number;
}

export async function reviewTranslation(
  job: TranslationJob,
  context: TranslationContext,
  sources: CueSources,
): Promise<ReviewReport | undefined> {
  const mode = job.opts.reviewPass ?? "off";
  if (mode === "off") return undefined;
  const { subtitle } = job;
  const translations = subtitle.texts("translatedText");
  const lines: ReviewLine[] = sources.texts.map((source, index) => ({
    source,
    translation: translations[index],
    keptSource: subtitle.keepsSource(index),
  }));
  const key = reviewKey(mode, lines);
  const deadline = AbortSignal.timeout(
    reviewTimeLimitMs(lines.length, job.opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS),
  );
  const ask = createJsonAsk(askLlm(job, AbortSignal.any([job.signal, deadline])), REVIEW_REQUEST);
  const onBatch = (done: ReviewProgress) => {
    subtitle.saveReview({ key, ...done });
    if (job.signal.aborted) throw controlledAbortError(job.signal);
  };
  job.opts.onReviewPhase?.(true);
  let proposal: ReviewProposal;
  try {
    const progress = subtitle.reviewProgress(key);
    proposal = await proposeReview(lines, reviewContext(job, context), ask, progress, onBatch, deadline);
  } finally {
    job.opts.onReviewPhase?.(false);
  }
  const { gap } = proposal;
  if (gap && gap.lines >= gap.of) return { outcome: { status: "skipped", reason: gap.reason }, flags: [], rejected: 0 };
  const flags = settleSuggestions(proposal.flags, lines, mode, suggestionGuard(job, sources));
  await subtitle.applyReviewFixes(
    new Map(
      flags.flatMap((flag) =>
        flag.applied && flag.suggestion !== undefined ? [[flag.index - 1, flag.suggestion]] : [],
      ),
    ),
  );
  return { outcome: { status: "reviewed", mode, ...(gap && { gap }) }, flags, rejected: proposal.rejected };
}

function askLlm(job: TranslationJob, signal: AbortSignal): AskLlm {
  return {
    connections: job.connections,
    health: job.health,
    signal,
    requestTimeoutMs: job.opts.requestTimeoutMs,
    idleFirst: job.idleFirst,
    onUsage: (conn, usage) => job.usageFor("review", conn)?.(usage),
    onConnectionError: ({ id, label }, error) =>
      job.opts.onConnectionError?.({ id, label, error: errorMessage(error) }),
  };
}

function reviewContext(job: TranslationJob, context: TranslationContext): ReviewContext {
  const { sourceLang, lang, reviewInstructions, reviewContextTokens } = job.opts;
  const named = isAutomaticSourceLanguage(sourceLang) ? undefined : sourceLang;
  const instructions = reviewInstructions
    ?.replaceAll("{{source_lang}}", named ?? "automatically detected")
    .replaceAll("{{lang}}", lang)
    .replaceAll("{{additional}}", "")
    .trim();
  return {
    sourceLang: named,
    targetLang: lang,
    notes: context.additional,
    glossary: context.glossary,
    ...(instructions && { instructions }),
    contextTokens: reviewContextTokens,
  };
}

function suggestionGuard(job: TranslationJob, sources: CueSources): SuggestionGuard {
  const { sourceLang = "", lang, outputCorrections = [] } = job.opts;
  const oneLanguage = !isAutomaticSourceLanguage(sourceLang) && languageKey(sourceLang) === languageKey(lang);
  const untranslated = untranslatedLineCheck(lang, sources.flat);
  return {
    ext: job.subtitle.outputExt,
    outputRules: splitChecked(outputCorrections).plain,
    isUntranslated: (source, text) => !oneLanguage && untranslated(source, text),
  };
}
