import type { LlmMode, ResolvedConnection } from "../connections.js";
import { errorMessage } from "../errors.js";
import type { CompiledCorrection, CorrectionCounts } from "../../shared/corrections.js";
import type { ReviewMode } from "../../shared/review.js";
import type { UsageKind } from "../../shared/usage.js";
import { type CloudProvider, type TokenUsage, translateSingle } from "./ai-client.js";
import type { HedgeTiming } from "./chunk-hedge.js";
import { createJobTranslator, runChunkPass, translateLeftovers } from "./chunk-pass.js";
import { retrySavedUntranslated } from "./chunk-worker.js";
import type { CheckResult } from "./correction-check.js";
import { buildTranslationContext } from "./job-context.js";
import { correctCues } from "./job-corrections.js";
import { reviewTranslation } from "./review-job.js";
import { SubtitleTranslation, type TranslationReport } from "./subtitle-translation.js";
import { createHalving } from "./fallback-policy.js";
import { createTranslationJob } from "./translation-job.js";
import { untranslatedLines } from "./untranslated-line.js";
import { splitIntoChunks } from "./utils.js";
import { sourceCueDigest } from "./work-key.js";
export {
  isSafeHttpUrl,
  type JobContextPlan,
  type ModelContextInfo,
  planJobContext,
  probeModelContext,
} from "./context-probe.js";
export {
  type TranslationErrorDiagnostics,
  summarizeTranslationError,
} from "./error-diagnostics.js";
export {
  PARTIAL_SUFFIX,
  partialOutputPath,
  removePartialOutput,
  resolveTranslatedOutputPath,
  type TranslationReport,
} from "./subtitle-translation.js";

// ── Core translation loop ─────────────────────────────────────────────────────

export interface TranslateFileOptions {
  srtPath: string;
  outputPath: string;
  /** Fail, and keep the finished chunks, when a file took the output name while the translation ran. */
  keepExistingOutput?: boolean;
  mediaDir?: string;
  prompt: string;
  lang: string;
  sourceLang?: string;
  additional: string;
  temperature: number;
  chunkSize: number;
  contextSize: number;
  parallelChunks: number;
  /** Dynamic analysis line cap from probeModelContext(). Falls back to 2000. */
  maxAnalysisLines?: number;
  /** Per-connection analysis line caps, by connection id; overrides maxAnalysisLines. */
  analysisLinesByConnection?: ReadonlyMap<string, number>;
  /** Per-job request timeout in ms. Overrides the module default (300s). */
  requestTimeoutMs?: number;
  onProgress?: (completed: number, total: number) => void;
  /** Gives the owning queue run access to the live cues until that run releases them. */
  onSubtitle?: (subtitle: SubtitleTranslation) => void;
  onRetry?: (attempt: number, error: unknown, backoff: number, maxRetries?: number) => void;
  onAnalysis?: (analysis: string) => void;
  /** Fingerprint the actual input before in-memory corrections, including when all cues are blank. */
  onSourceRead?: (digest: string) => void;
  abortSignal?: AbortSignal;
  disableToolCalls?: boolean;
  /**
   * Refinement Pass (Pass 2). When true, each translated chunk is sent back to
   * the LLM for an editing pass that polishes flow/tone. Purely additive: a
   * refined chunk is accepted only if it returns the exact same line count,
   * otherwise the original pass-1 translation is kept. Default false.
   */
  refinePass?: boolean;
  reviewPass?: ReviewMode;
  /** The translation prompt when the user wrote it (a task's override or an edited default), for the review to know the style asked for. */
  reviewInstructions?: string;
  /** The smallest context window a probe found among the job's connections, which sizes the review's requests. */
  reviewContextTokens?: number;
  /** Fired when the review starts and ends, however it ends. */
  onReviewPhase?: (running: boolean) => void;
  /**
   * Series-Wide Memory (§2). When true, a `.subsmelt_glossary.json` file in the
   * translated file's own folder is loaded before analysis (seeding the context
   * with prior files' terms) and updated after analysis with newly-extracted
   * glossary terms. Purely additive: when false, behavior is unchanged and the
   * file is never read or written. Default false.
   */
  seriesMemory?: boolean;
  /** The connection pool, primary first. Must not be empty. */
  connections: ResolvedConnection[];
  /** single | fallback | parallel. Defaults to "single". */
  llmMode?: LlmMode;
  /**
   * Chunk requests each connection's server takes at once, by connection id.
   * A chunk sent to a connection the job has not reserved waits for a slot
   * under it, so a fallback is held to its own limit and not the primary's.
   * Split mode starts this many workers per server; a connection missing from
   * it gets one.
   */
  parallelByConnection?: ReadonlyMap<string, number>;
  /**
   * Sends this file's chunks to every connection at once, each held to its own
   * limit in parallelByConnection, and re-sends a stalled chunk to another
   * machine. Only the queue's llm_split_file mode sets this; it replaces
   * acquireConnection and reservedConnectionIds for the file.
   */
  split?: { hedgeTiming?: Partial<HedgeTiming> };
  /**
   * Identifies this work (see work-key.ts). When set, translated cues are saved as
   * chunks finish, and a later run with the same key translates only the rest.
   */
  resumeKey?: string;
  /** Fired when a run keeps cues translated by an earlier run. */
  onResumed?: (keptCues: number, totalCues: number, connections: readonly string[]) => void;
  /** An analysis saved by an earlier run of this same work: used instead of calling the LLM. */
  savedAnalysis?: string;
  /** Fired when the analysis pass starts and ends, however it ends. */
  onAnalysisPhase?: (running: boolean) => void;
  /** Fired once per connection the moment it first produces a translation. */
  onConnectionUsed?: (info: { id: string; label: string }) => void;
  /** Fired whenever a success comes from a different connection than the last one reported here. */
  onConnectionActive?: (info: { id: string; label: string }) => void;
  /** Fired when a connection exhausts its retries and the job cascades to the next. `invalidReply`: it answered, but the reply did not fit the chunk. */
  onConnectionError?: (info: { id: string; label: string; error: string; invalidReply?: boolean }) => void;
  /** Fired when a connection fails its 5×/5s availability probe and is skipped. */
  onConnectionUnavailable?: (info: { id: string; label: string; error: string }) => void;
  /** Fired when repeated timeouts drop a connection for the rest of this job only. */
  onConnectionDropped?: (info: { id: string; label: string; error: string }) => void;
  /**
   * Optional cross-job connection mutex. Queue-level parallel jobs reserve their
   * primary connection for the whole file; fallback users wait here until that
   * primary job releases it.
   */
  acquireConnection?: (conn: ResolvedConnection, signal?: AbortSignal) => Promise<() => void>;
  /** Connections already reserved by this job (so translateFile must not re-lock). */
  reservedConnectionIds?: Iterable<string>;
  /**
   * True while a connection's machine is busy with other work (a transcription
   * on the same GPU). Asked before every chunk; busy connections move to the
   * back of the order, so a fallback takes over and the primary returns when free.
   */
  isConnectionBusy?: (conn: ResolvedConnection) => boolean;
  /** Fired after each successful LLM call, naming what it was for and which connection ran it. */
  onUsage?: (u: UsageEvent) => void;
  /**
   * Subtitle corrections (src/shared/corrections.ts). Source rules fix each
   * cue's text before analysis and translation, so the LLM reads "Sereniti",
   * not Whisper's "Serenity"; output rules fix each translated cue just before
   * the final save. Both default to none.
   */
  sourceCorrections?: readonly CompiledCorrection[];
  outputCorrections?: readonly CompiledCorrection[];
  /** Terms the translator must keep as written; joined into the per-chunk glossary. */
  pinnedTerms?: readonly string[];
  /** Replacements made, per stage, by rule id; fired only when a stage changed something. */
  onCorrections?: (stage: "source" | "output", counts: CorrectionCounts) => void;
  /** What the "check with the translator" rules confirmed and kept, per stage. */
  onCorrectionChecks?: (stage: "source" | "output", result: CheckResult) => void;
}

/** One successful LLM call's tokens, attributed. */
export type UsageEvent = TokenUsage & { kind: UsageKind; connection: ResolvedConnection };

export async function translateFile(opts: TranslateFileOptions): Promise<TranslationReport> {
  const subtitle = SubtitleTranslation.open(opts);
  const job = createTranslationJob(opts, subtitle);
  if (subtitle.total === 0) throw new Error("No subtitle cues found");
  opts.onSubtitle?.(subtitle);
  opts.onSourceRead?.(sourceCueDigest(subtitle.cues));
  await correctCues(job, "source");
  subtitle.reportProgress();

  const sources = subtitle.sources();
  const allTexts = sources.flat.filter((text) => text.length > 0);
  if (allTexts.length === 0) {
    subtitle.startTranslation();
    subtitle.publishAsIs(job.signal);
    return subtitle.report();
  }

  const context = await buildTranslationContext(job, allTexts);
  subtitle.startTranslation();
  const work = {
    job,
    context,
    sources,
    translator: createJobTranslator(job, context.systemPrompt),
    untranslated: untranslatedLines(opts.lang, sources.flat),
    halving: createHalving(),
  };
  const chunks = splitIntoChunks(subtitle.cues, opts.chunkSize);
  const queue = subtitle.resume(chunks, sources.texts);
  await retrySavedUntranslated(work, subtitle.untranslatedChunks(chunks));
  await runChunkPass(work, queue);
  await translateLeftovers(work);
  subtitle.fillMissing();
  subtitle.finishTranslation();
  await correctCues(job, "output");
  const review = await reviewTranslation(job, context, sources);

  // Publish the complete subtitle from private staging. The public .part file
  // remains available to Preview until the finished subtitle is in place.
  await subtitle.flush();
  subtitle.publish(job.signal);
  return { ...subtitle.report(), ...(review && { review }) };
}

/** Test LLM connection by translating a simple phrase */
export async function testConnection(opts: {
  apiKey: string;
  apiHost: string;
  model: string;
  provider?: CloudProvider;
  cutOffRetryEffort?: string;
  temperature: number;
}): Promise<{ ok: boolean; message: string }> {
  try {
    const result = await translateSingle("Hello, how are you?", {
      ...opts,
      systemPrompt: "Translate to Traditional Chinese (Taiwan).",
    });
    return { ok: true, message: `Success: "${result}"` };
  } catch (error) {
    return { ok: false, message: errorMessage(error) || "Connection failed" };
  }
}
