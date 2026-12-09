import { errorMessage } from "../errors.js";
import { languageKey } from "../youtube/subtitle-routes.js";
import { type CompiledCorrection, splitChecked } from "../../shared/corrections.js";
import type { ActiveReviewMode, ReviewFlag, ReviewRefusal, ReviewResult, UnreadLines } from "../../shared/review.js";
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
  reviewKey,
  reviewTimeLimitMs,
  type SuggestionGuard,
  settleSuggestions,
} from "./review-pass.js";
import type { CueSources } from "./subtitle-translation.js";
import type { TranslationJob } from "./translation-job.js";
import { untranslatedLineCheck } from "./untranslated-line.js";

export interface ReviewReport extends ReviewResult {
  rejected: number;
  /** Where the lines of the outcome's gap are; none for a review that read every line. */
  unread: UnreadLines;
}

/** The report of a review that could not run at all. */
export const refusedReview = (reason: ReviewRefusal): ReviewReport => ({
  outcome: { status: "skipped", reason },
  flags: [],
  rejected: 0,
  unread: [],
});

/** Where a review keeps the lines it has gone past, so a stopped review goes on from there. */
export interface ReviewProgressStore {
  load(key: string): ReviewProgress;
  save(key: string, progress: ReviewProgress): void;
}

/** One review of a file's lines: the same for a review after translation and for Review now. */
export interface ReviewRun {
  mode: ActiveReviewMode;
  lines: ReviewLine[];
  context: ReviewContext;
  /** The job's connections; its signal is the job's stop. */
  llm: AskLlm;
  guard: SuggestionGuard;
  progress: ReviewProgressStore;
  onPhase?: (running: boolean) => void;
}

/**
 * Reviews the lines within the review's time limit and settles each flag's
 * suggestion. In fix mode a usable suggestion comes back applied, for the
 * caller to write; nothing here writes the file.
 */
export async function runReview(run: ReviewRun): Promise<ReviewReport> {
  const { mode, lines, llm } = run;
  const key = reviewKey(mode, lines);
  const deadline = AbortSignal.timeout(reviewTimeLimitMs(lines.length, llm.requestTimeoutMs ?? REQUEST_TIMEOUT_MS));
  const ask = createJsonAsk({ ...llm, signal: AbortSignal.any([llm.signal, deadline]) }, REVIEW_REQUEST);
  const onBatch = (done: ReviewProgress) => {
    run.progress.save(key, done);
    if (llm.signal.aborted) throw controlledAbortError(llm.signal);
  };
  run.onPhase?.(true);
  try {
    const proposal = await proposeReview(lines, run.context, ask, run.progress.load(key), onBatch, deadline);
    const { gap } = proposal;
    if (gap && gap.lines >= gap.of) return refusedReview(gap.reason);
    const flags = settleSuggestions(proposal.flags, lines, mode, run.guard);
    const { rejected, unread } = proposal;
    return { outcome: { status: "reviewed", mode, ...(gap && { gap }) }, flags, rejected, unread };
  } finally {
    run.onPhase?.(false);
  }
}

/** The suggestions a fix-mode review settled as corrections, by line. */
export const reviewFixes = (flags: readonly ReviewFlag[]) =>
  flags.flatMap((flag) =>
    flag.applied && flag.suggestion !== undefined ? [{ ...flag, suggestion: flag.suggestion }] : [],
  );

/** The review after a translation, of the lines the job holds in memory. */
export async function reviewTranslation(
  job: TranslationJob,
  context: TranslationContext,
  sources: CueSources,
): Promise<ReviewReport | undefined> {
  const mode = job.opts.reviewPass ?? "off";
  if (mode === "off") return undefined;
  const { subtitle, opts } = job;
  const translations = subtitle.texts("translatedText");
  const lines: ReviewLine[] = sources.texts.map((source, index) => ({
    source,
    translation: translations[index],
    keptSource: subtitle.keepsSource(index),
  }));
  const report = await runReview({
    mode,
    lines,
    context: reviewContextFor(opts, context),
    llm: askLlm(job),
    guard: suggestionGuardFor({ ...opts, ext: subtitle.outputExt, sourceTexts: sources.flat }),
    progress: {
      load: (key) => subtitle.reviewProgress(key),
      save: (key, done) => subtitle.saveReview({ key, ...done }),
    },
    onPhase: opts.onReviewPhase,
  });
  await subtitle.applyReviewFixes(new Map(reviewFixes(report.flags).map((flag) => [flag.index - 1, flag.suggestion])));
  return report;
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

export interface ReviewLanguages {
  sourceLang?: string;
  lang: string;
  /** The translation prompt the user wrote, if they wrote one. */
  reviewInstructions?: string;
  reviewContextTokens?: number;
}

export function reviewContextFor(
  { sourceLang, lang, reviewInstructions, reviewContextTokens }: ReviewLanguages,
  context: Pick<TranslationContext, "additional" | "glossary">,
): ReviewContext {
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

export function suggestionGuardFor(input: {
  ext: string;
  sourceLang?: string;
  lang: string;
  outputCorrections?: readonly CompiledCorrection[];
  /** Each line's source with its breaks folded, which the untranslated check compares against. */
  sourceTexts: string[];
}): SuggestionGuard {
  const { sourceLang = "", lang, outputCorrections = [] } = input;
  const oneLanguage = !isAutomaticSourceLanguage(sourceLang) && languageKey(sourceLang) === languageKey(lang);
  const untranslated = untranslatedLineCheck(lang, input.sourceTexts);
  return {
    ext: input.ext,
    outputRules: splitChecked(outputCorrections).plain,
    isUntranslated: (source, text) => !oneLanguage && untranslated(source, text),
  };
}
