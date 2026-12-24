import fs from "node:fs";
import path from "node:path";
import { updateJob, type JobRow } from "../db.js";
import { DependencyUnavailableError } from "../dependency-unavailable.js";
import { cleanupRestored, recordCleanup } from "../cleanup-records.js";
import { editCueTexts, rewriteSubtitleFile } from "../corrections.js";
import { errorMessage } from "../errors.js";
import { logger } from "../logger.js";
import {
  cleanupProgress,
  contentSha,
  markTranscript,
  transcriptMark,
  type TranscriptMark,
} from "../transcript-marks.js";
import { isSafeReplacement } from "../translator/review-pass.js";
import { controlledAbortError } from "../translator/ai-client.js";
import { isAbort } from "../translator/chunk-translator.js";
import { ContextOverflowError } from "../translator/context-overflow.js";
import { cuesOf, parseSubtitle } from "../translator/convert.js";
import type { CueEdit } from "../translator/cue-edits.js";
import { isBlankCueText } from "../translator/cues.js";
import { type AskLlm, createJsonAsk } from "../translator/json-ask.js";
import { CLEANUP_REQUEST, proposeCleanup } from "../translator/transcript-cleanup.js";
import type { CompiledCorrection } from "../../shared/corrections.js";
import { correctCueText } from "../correction-matcher.js";
import type { TranscriptCleanup, TranscriptCleanupSkip } from "../../shared/transcript-cleanup.js";

export interface CleanupStep {
  job: JobRow;
  srtName: string;
  language?: string;
  hints: readonly string[];
  plainSourceRules: readonly CompiledCorrection[];
  llm: AskLlm;
}

export async function cleanJobTranscript(step: CleanupStep): Promise<void> {
  report(step, await cleanTranscript(step));
}

async function cleanTranscript(step: CleanupStep): Promise<TranscriptCleanup> {
  const { job, srtName } = step;
  const bytes = fs.readFileSync(job.srt_path);
  const sha = contentSha(bytes);
  const mark = transcriptMark(sha);
  if (mark !== "transcribed") return { status: "skipped", reason: skipReason(job.srt_path, mark) };
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const format = formatOf(job.srt_path);
    // Keep cue indices stable while excluding invisible lines from prompts and proposed edits.
    const texts = cuesOf(parseSubtitle(content, format)).map((cue) => {
      const text = String(cue.data?.text ?? "");
      return isBlankCueText(text, format) ? "" : text;
    });
    const models = step.llm.connections.map(({ id, provider, model, apiHost }) => [id, provider, model, apiHost]);
    const fingerprint = contentSha(Buffer.from(JSON.stringify([format, step.language, step.hints, models])));
    const proposal = await proposeCleanup(
      texts,
      { language: step.language, hints: step.hints },
      createJsonAsk(step.llm, CLEANUP_REQUEST),
      cleanupProgress(sha, fingerprint),
    );
    if (!proposal) return { status: "skipped", reason: "no_answer" };
    const safe = proposal.edits.filter(
      ({ index, text }) => !isBlankCueText(text, format) && isSafeReplacement(texts[index - 1], text, format),
    );
    const rejected = proposal.rejected + proposal.edits.length - safe.length;
    if (rejected) {
      const message = `Transcript cleanup refused ${rejected} edit(s) that changed too much`;
      logger.info("translate", message, job.id, { stage: "transcript_cleanup" });
    }
    const edits = reapplyPlainRules(safe, texts, step.plainSourceRules);
    if (edits.length) {
      const saved = saveEdits(job.srt_path, content, edits);
      if (saved.error) throw new Error(saved.error);
    }
    // After the rename: a crash before it leaves these bytes on disk, to clean on the next run.
    markTranscript(sha, "cleaned");
    recordCleanup(
      job.srt_path,
      texts.length,
      edits.map(({ index, text }) => ({ index, before: texts[index - 1], after: text })),
    );
    return { status: "cleaned", lines: edits.length };
  } catch (error) {
    if (isAbort(error) || error instanceof DependencyUnavailableError) throw error;
    if (error instanceof ContextOverflowError) return { status: "skipped", reason: "no_answer" };
    logger.warn("translate", `Transcript cleanup not saved to ${srtName}: ${errorMessage(error)}`, job.id, {
      stage: "transcript_cleanup",
    });
    return { status: "skipped", reason: "not_saved" };
  }
}

function skipReason(srtPath: string, mark: TranscriptMark | null): TranscriptCleanupSkip {
  if (mark !== "cleaned") return "not_transcript";
  return cleanupRestored(srtPath) ? "restored" : "already_cleaned";
}

function reapplyPlainRules(
  edits: readonly CueEdit[],
  texts: readonly string[],
  rules: readonly CompiledCorrection[],
): CueEdit[] {
  return edits
    .map(({ index, text }) => ({
      index,
      text: text
        .split("\n")
        .map((line) => correctCueText(line, rules).text)
        .join("\n"),
    }))
    .filter(({ index, text }) => text !== texts[index - 1]);
}

function saveEdits(srtPath: string, read: string, edits: readonly CueEdit[]) {
  return rewriteSubtitleFile(
    srtPath,
    (content, ext) => {
      if (content !== read) throw new Error("the transcript changed while it was being cleaned");
      return editCueTexts(content, ext, edits);
    },
    "cleaned",
  );
}

const formatOf = (filePath: string) => path.extname(filePath).toLowerCase().replace(/^\./, "");

function report({ job, srtName }: CleanupStep, outcome: TranscriptCleanup): void {
  updateJob(job.id, { transcript_cleanup: JSON.stringify(outcome) });
  const message =
    outcome.status === "cleaned"
      ? `Transcript cleanup fixed ${outcome.lines} line(s) in ${srtName}`
      : `Transcript cleanup skipped for ${srtName}: ${SKIP_REASONS[outcome.reason]}`;
  logger.info("translate", message, job.id, { stage: "transcript_cleanup", ...outcome });
}

const SKIP_REASONS = {
  not_transcript: "not a transcript SubSmelt wrote, or changed since",
  already_cleaned: "already cleaned",
  restored: "restored to its text before the cleanup, so it is not cleaned again",
  not_saved: "the cleaned transcript could not be saved",
  no_answer: "the LLM gave no usable answer, so the transcript stays as transcribed and the next run tries again",
} as const;

const lockTails = new Map<string, Promise<void>>();

/** Runs `fn` once no other job prepares the same file. A cancel or a stop through `signal` ends the wait. */
export async function withSourceLock<T>(srtPath: string, fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  const key = realKey(srtPath);
  const previous = lockTails.get(key) ?? Promise.resolve();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => held);
  lockTails.set(key, tail);
  // Dropped once every holder up to this one is done, not when this wait ends: a
  // cancelled wait must not let the next job in while the file is still being prepared.
  void tail.then(() => {
    if (lockTails.get(key) === tail) lockTails.delete(key);
  });
  try {
    await untilDoneOrAborted(previous, signal);
    return await fn();
  } finally {
    release();
  }
}

function untilDoneOrAborted(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(controlledAbortError(signal));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

function realKey(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}
