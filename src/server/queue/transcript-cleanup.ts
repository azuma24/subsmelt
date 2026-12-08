import fs from "node:fs";
import path from "node:path";
import { getJob, updateJob, type JobRow } from "../db.js";
import { DependencyUnavailableError } from "../dependency-unavailable.js";
import { editCueTexts, rewriteSubtitleFile } from "../corrections.js";
import { errorMessage } from "../errors.js";
import { logger } from "../logger.js";
import { contentSha, markCleaned, transcriptMark } from "../transcript-marks.js";
import { isAbort } from "../translator/chunk-translator.js";
import { cuesOf, parseSubtitle } from "../translator/convert.js";
import type { CueEdit } from "../translator/cue-edits.js";
import { createCleanupAsk, proposeCleanup, type CleanupLlm } from "../translator/transcript-cleanup.js";
import { correctCueText, type CompiledCorrection } from "../../shared/corrections.js";
import type { TranscriptCleanup } from "../../shared/transcript-cleanup.js";

/**
 * The transcript cleanup step of a translation job (translator/transcript-cleanup.ts
 * asks the LLM). It runs before the job takes its work key, so the key names the
 * cleaned bytes and a resumed job keeps its chunks, and only on a transcript
 * SubSmelt's Whisper wrote (transcript-marks.ts). The cleaned bytes are marked,
 * so a second task for the same transcript, or a rerun, leaves them as they are.
 */

export interface CleanupStep {
  job: JobRow;
  srtName: string;
  /** The task's source language, unless automatic. */
  language?: string;
  hints: readonly string[];
  /** Plain source correction rules, applied to each edit so the cleaned file needs no correction again. */
  rules: readonly CompiledCorrection[];
  llm: CleanupLlm;
}

/** Cleans the job's source when it is a transcript not cleaned yet, and records on the job what it did. */
export async function cleanJobTranscript(step: CleanupStep): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(step.job.srt_path);
  } catch {
    // The translation reports the missing or unreadable source.
    return;
  }
  report(step, await cleanTranscript(step, bytes));
}

async function cleanTranscript(step: CleanupStep, bytes: Buffer): Promise<TranscriptCleanup> {
  const { job, srtName } = step;
  const sha = contentSha(bytes);
  const mark = transcriptMark(sha);
  if (mark !== "transcribed") {
    return { status: "skipped", reason: mark === "cleaned" ? "already_cleaned" : "not_transcript" };
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const texts = cuesOf(parseSubtitle(content, formatOf(job.srt_path))).map((cue) => String(cue.data?.text ?? ""));
    const proposal = await proposeCleanup(
      texts,
      { language: step.language, hints: step.hints },
      createCleanupAsk(step.llm),
    );
    if (proposal.rejected) {
      const message = `Transcript cleanup refused ${proposal.rejected} edit(s) that changed too much`;
      logger.info("translate", message, job.id, { stage: "transcript_cleanup" });
    }
    const edits = withRules(proposal.edits, texts, step.rules);
    let cleanedSha = sha;
    if (edits.length) {
      const saved = saveEdits(job.srt_path, content, edits);
      if (saved.error) throw new Error(saved.error);
      cleanedSha = saved.after ?? sha;
    }
    markCleaned([sha, cleanedSha]);
    return { status: "cleaned", lines: edits.length, failedBatches: proposal.failedBatches };
  } catch (error) {
    if (isAbort(error) || error instanceof DependencyUnavailableError) throw error;
    logger.warn("translate", `Transcript cleanup not saved to ${srtName}: ${errorMessage(error)}`, job.id, {
      stage: "transcript_cleanup",
    });
    return { status: "skipped", reason: "not_saved" };
  }
}

/** Runs the plain source rules on each edit, so no edit undoes a correction, and drops an edit that ends as the cue was. */
function withRules(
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
  return rewriteSubtitleFile(srtPath, (content, ext) => {
    // A new transcript written at this path meanwhile is not the one the edits were made for.
    if (content !== read) throw new Error("the transcript changed while it was being cleaned");
    return editCueTexts(content, ext, edits);
  });
}

const formatOf = (filePath: string) => path.extname(filePath).toLowerCase().replace(/^\./, "");

function report({ job, srtName }: CleanupStep, outcome: TranscriptCleanup): void {
  // A resumed job finds its own cleanup done; the details keep what that run did.
  const stored = getJob(job.id)?.transcript_cleanup;
  if (!(outcome.status === "skipped" && outcome.reason === "already_cleaned" && stored)) {
    updateJob(job.id, { transcript_cleanup: JSON.stringify(outcome) });
  }
  const message =
    outcome.status === "cleaned"
      ? `Transcript cleanup fixed ${outcome.lines} line(s) in ${srtName}${
          outcome.failedBatches
            ? `; ${outcome.failedBatches} batch(es) got no usable answer and stay as transcribed`
            : ""
        }`
      : `Transcript cleanup skipped for ${srtName}: ${SKIP_REASONS[outcome.reason]}`;
  logger.info("translate", message, job.id, { stage: "transcript_cleanup", ...outcome });
}

const SKIP_REASONS = {
  not_transcript: "not a transcript SubSmelt wrote, or changed since",
  already_cleaned: "already cleaned",
  not_saved: "the cleaned transcript could not be saved",
} as const;

/** One cleanup at a time per file, so a second task for the same transcript waits and then finds it cleaned. */
const lockTails = new Map<string, Promise<void>>();

export async function withSourceLock<T>(srtPath: string, fn: () => Promise<T>): Promise<T> {
  const key = realKey(srtPath);
  const previous = lockTails.get(key) ?? Promise.resolve();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => held);
  lockTails.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (lockTails.get(key) === tail) lockTails.delete(key);
  }
}

function realKey(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}
