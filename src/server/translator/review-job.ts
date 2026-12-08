import { errorMessage } from "../errors.js";
import { languageKey } from "../youtube/subtitle-routes.js";
import { splitChecked } from "../../shared/corrections.js";
import type { JobReview } from "../../shared/review.js";
import { controlledAbortError } from "./ai-client.js";
import type { TranslationContext } from "./job-context.js";
import { type AskLlm, createJsonAsk } from "./json-ask.js";
import { isAutomaticSourceLanguage } from "./prompt.js";
import {
  proposeReview,
  REVIEW_REQUEST,
  type ReviewContext,
  type ReviewLine,
  reviewKey,
  type SuggestionGuard,
  settleSuggestions,
} from "./review-pass.js";
import type { CueSources } from "./subtitle-translation.js";
import type { TranslationJob } from "./translation-job.js";
import { untranslatedLineCheck } from "./untranslated-line.js";

/** A review's result, and how many reply entries it dropped, for the job's log. */
export interface ReviewReport extends JobReview {
  rejected: number;
}

/**
 * The review pass, run on the text about to be published: the LLM reads each
 * source line beside its translation and flags meaning errors, and fix mode
 * writes the corrections that pass the guard. Undefined when the option is off.
 * A review left without a usable answer changes nothing.
 */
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
  const ask = createJsonAsk(askLlm(job), REVIEW_REQUEST);
  const proposal = await proposeReview(
    lines,
    reviewContext(job, context),
    ask,
    subtitle.reviewProgress(key),
    (done) => {
      subtitle.saveReview({ key, ...done });
      if (job.signal.aborted) throw controlledAbortError(job.signal);
    },
  );
  if (!proposal) return { outcome: { status: "skipped", reason: "no_answer" }, flags: [], rejected: 0 };
  const flags = settleSuggestions(proposal.flags, lines, mode, suggestionGuard(job, sources));
  // A save still queued would record the untranslated cues after a correction
  // while the checkpoint keeps the pass-1 text, so every save lands first.
  await subtitle.flush();
  for (const flag of flags) {
    if (flag.applied && flag.suggestion !== undefined) subtitle.applyReviewFix(flag.index - 1, flag.suggestion);
  }
  return { outcome: { status: "reviewed", mode }, flags, rejected: proposal.rejected };
}

function askLlm(job: TranslationJob): AskLlm {
  return {
    connections: job.connections,
    health: job.health,
    signal: job.signal,
    requestTimeoutMs: job.opts.requestTimeoutMs,
    idleFirst: job.idleFirst,
    onUsage: (conn, usage) => job.usageFor("review", conn)?.(usage),
    onConnectionError: ({ id, label }, error) =>
      job.opts.onConnectionError?.({ id, label, error: errorMessage(error) }),
  };
}

function reviewContext(job: TranslationJob, context: TranslationContext): ReviewContext {
  const { sourceLang, lang } = job.opts;
  return {
    sourceLang: isAutomaticSourceLanguage(sourceLang) ? undefined : sourceLang,
    targetLang: lang,
    notes: context.additional,
    glossary: context.glossary,
  };
}

/** A job into the language it is from keeps its lines in that language, so none reads as untranslated. */
function suggestionGuard(job: TranslationJob, sources: CueSources): SuggestionGuard {
  const { sourceLang = "", lang, outputCorrections = [] } = job.opts;
  const oneLanguage = !isAutomaticSourceLanguage(sourceLang) && languageKey(sourceLang) === languageKey(lang);
  const untranslated = untranslatedLineCheck(lang, sources.flat);
  return {
    outputRules: splitChecked(outputCorrections).plain,
    isUntranslated: (source, text) => !oneLanguage && untranslated(source, text),
  };
}
