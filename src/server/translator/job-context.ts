import type { ResolvedConnection } from "../connections.js";
import { errorMessage } from "../errors.js";
import { isAbort } from "./chunk-translator.js";
import {
  analyzeSubtitlesForContext,
  buildChunkGlossary,
  buildSeriesGlossarySeed,
  type GlossaryEntry,
  loadSeriesGlossary,
  mergeSeriesGlossary,
  type SeriesGlossary,
} from "./context.js";
import type { TranslateFileOptions } from "./engine.js";
import { buildTranslationSystemPrompt } from "./prompt.js";
import { throwWhenEveryConnectionIsDown, type TranslationJob } from "./translation-job.js";

/** What every chunk prompt of a file shares, built once before the first chunk. */
export interface TranslationContext {
  /** The job's additional instructions, followed by the series glossary and the analysis. */
  readonly additional: string;
  /** Pinned terms, then every term the analysis and the series glossary know, for each chunk to scan. */
  readonly glossary: GlossaryEntry[];
  readonly systemPrompt: string;
}

export async function buildTranslationContext(job: TranslationJob, allTexts: string[]): Promise<TranslationContext> {
  const { opts } = job;
  // Series-Wide Memory (§2) — seed the context with prior files' glossary terms
  // from this folder's .subsmelt_glossary.json. Best-effort: a missing/corrupt
  // file simply yields no seed. Only active when seriesMemory is enabled.
  const seriesGlossary = opts.seriesMemory ? loadSeriesGlossary(opts.srtPath) : null;
  const analysis = await analyse(job, allTexts);
  if (analysis) opts.onAnalysis?.(analysis);
  const { additional, glossary, parsedGlossary } = contextFromAnalysis(opts, seriesGlossary, analysis);

  // Series-Wide Memory (§2) — merge newly-extracted terms back into the series
  // file so the next file in this folder inherits them. Best-effort, never fatal.
  if (opts.seriesMemory && parsedGlossary.length > 0) {
    mergeSeriesGlossary(opts.srtPath, parsedGlossary);
  }

  const systemPrompt = buildTranslationSystemPrompt({
    prompt: opts.prompt,
    lang: opts.lang,
    sourceLang: opts.sourceLang,
    additional,
  });
  return { additional, glossary, systemPrompt };
}

type ContextInputs = Pick<TranslateFileOptions, "additional" | "pinnedTerms">;

function contextFromAnalysis(opts: ContextInputs, seriesGlossary: SeriesGlossary | null, analysis: string) {
  let additional = appendBlock(opts.additional, seriesGlossary ? buildSeriesGlossarySeed(seriesGlossary) : "");
  if (analysis) additional = appendBlock(additional, `[Context]\n${analysis}`);
  // Active Glossary Injection (§1) — parse the analysis blob into structured
  // {term, translation} pairs once, then merge the series glossary on top so
  // every known term is available for per-chunk scanning. Purely additive: if
  // nothing parses, this is an empty list and chunk prompts are unchanged.
  const { chunkGlossary, parsedGlossary } = buildChunkGlossary(analysis, seriesGlossary);
  return { additional, glossary: withPinnedTerms(opts.pinnedTerms ?? [], chunkGlossary), parsedGlossary };
}

/** The notes and glossary a finished file was translated with, rebuilt from its saved analysis without the LLM. */
export function savedTranslationContext(
  opts: ContextInputs & Pick<TranslateFileOptions, "srtPath" | "seriesMemory">,
  analysis: string,
): Pick<TranslationContext, "additional" | "glossary"> {
  const seriesGlossary = opts.seriesMemory ? loadSeriesGlossary(opts.srtPath) : null;
  const { additional, glossary } = contextFromAnalysis(opts, seriesGlossary, analysis);
  return { additional, glossary };
}

function appendBlock(text: string, block: string): string {
  return block ? `${text ? `${text}\n\n` : ""}${block}` : text;
}

/** Correction terms win over whatever the analysis suggested for the same term. */
function withPinnedTerms(pinnedTerms: readonly string[], glossary: GlossaryEntry[]): GlossaryEntry[] {
  const pinned = new Set(pinnedTerms.map((term) => term.toLowerCase()));
  return [
    ...pinnedTerms.map((term) => ({ term, translation: term })),
    ...glossary.filter((entry) => !pinned.has(entry.term.toLowerCase())),
  ];
}

/**
 * Context analysis runs for every file regardless of length — short clips
 * (tech talks, interviews) still carry glossary-worthy terms worth pinning.
 * It uses the same connection fallback/availability gate as translation so a
 * down primary source doesn't fail the job before chunk fallback can start.
 */
async function analyse(job: TranslationJob, allTexts: string[]): Promise<string> {
  const { opts } = job;
  if (opts.savedAnalysis) return opts.savedAnalysis;
  let failure: unknown;
  opts.onAnalysisPhase?.(true);
  try {
    for (const conn of job.idleFirst(job.connections)) {
      try {
        const analysis = await job.health.withConnection(conn, () => analyzeOn(job, conn, allTexts));
        job.markUsed(conn);
        return analysis;
      } catch (e) {
        if (isAbort(e)) throw e;
        failure = e;
        opts.onConnectionError?.({ id: conn.id, label: conn.label, error: String(errorMessage(e) || e) });
      }
    }
  } finally {
    opts.onAnalysisPhase?.(false);
  }
  if (failure) throwWhenEveryConnectionIsDown(job, failure);
  return "";
}

function analyzeOn(job: TranslationJob, conn: ResolvedConnection, allTexts: string[]): Promise<string> {
  const { opts } = job;
  return analyzeSubtitlesForContext(allTexts, {
    apiKey: conn.apiKey,
    apiHost: conn.apiHost,
    model: conn.model,
    provider: conn.provider,
    cutOffRetryEffort: conn.cutOffRetryEffort,
    lang: opts.lang,
    temperature: 0.3,
    abortSignal: job.signal,
    maxAnalysisLines: opts.analysisLinesByConnection?.get(conn.id) ?? opts.maxAnalysisLines,
    requestTimeoutMs: opts.requestTimeoutMs,
    onUsage: job.usageFor("analysis", conn),
  });
}
