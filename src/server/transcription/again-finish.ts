import fs from "node:fs";
import path from "node:path";
import { forgetCleanup } from "../cleanup-records.js";
import db, { clearFinishedJobs } from "../db.js";
import { jobIsOver, removeDeadJobs } from "../dead-jobs.js";
import { errorMessage } from "../errors.js";
import { folderPolicy } from "../folder-settings.js";
import { removeJobPartialOutput } from "../job-output.js";
import { scanStartsQueue } from "../library-scan.js";
import { logger } from "../logger.js";
import { caseKey } from "../media-paths.js";
import { runQueueSafely } from "../queue.js";
import { MEDIA_DIR, scanFolder } from "../scanner.js";
import { contentSha } from "../transcript-marks.js";
import { fileStamp } from "./again-provenance.js";
import type { TranscribeAgainOutcome } from "../../shared/transcribe-again.js";

interface ConfirmedFile {
  path: string;
  stamp: string;
}

export interface Replacement {
  transcript: ConfirmedFile;
  translations: Array<ConfirmedFile & { remove: boolean }>;
}

const isConfirmedFile = (value: unknown): value is ConfirmedFile =>
  typeof (value as ConfirmedFile | null)?.path === "string" && typeof (value as ConfirmedFile).stamp === "string";

export function replacementOf(request: Record<string, unknown>): Replacement | undefined {
  const value = request.replace as Partial<Replacement> | undefined;
  if (!value || !isConfirmedFile(value.transcript)) return undefined;
  const { translations } = value;
  if (!Array.isArray(translations)) return undefined;
  if (!translations.every((file) => isConfirmedFile(file) && typeof file.remove === "boolean")) return undefined;
  return { transcript: value.transcript, translations };
}

const unchanged = (file: ConfirmedFile) => fileStamp(file.path) === file.stamp;

const agreedFile = (replacement: Replacement, named: string) =>
  [replacement.transcript, ...replacement.translations.filter((file) => file.remove)].find(
    (entry) => caseKey(entry.path) === caseKey(named),
  );

/** The bytes a run put, or was about to put, at a path. A crash can leave them there with the run unfinished. */
export interface WrittenTranscript {
  path: string;
  sha256: string;
}

export function holdsWrittenTranscript(named: string, written: WrittenTranscript): boolean {
  if (caseKey(written.path) !== caseKey(named)) return false;
  try {
    return contentSha(fs.readFileSync(named)) === written.sha256;
  } catch {
    return false;
  }
}

/** Whether the run may write over `named`: a file the person agreed to, unchanged, or the one this run wrote before. */
export function mayOverwrite(replacement: Replacement, named: string, written?: WrittenTranscript): boolean {
  const agreed = agreedFile(replacement, named);
  return (
    (agreed !== undefined && unchanged(agreed)) || (written !== undefined && holdsWrittenTranscript(named, written))
  );
}

function deleteFile(file: string): boolean {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch (error) {
    logger.warn("system", `Kept ${path.basename(file)}: it could not be removed: ${errorMessage(error)}`);
    return false;
  }
}

function claimingJob(transcript: string, file: ConfirmedFile) {
  return db
    .prepare("SELECT id, output_path FROM jobs WHERE srt_path = ? AND output_claim = ? AND status = 'done'")
    .get(transcript, caseKey(file.path)) as { id: number; output_path: string } | undefined;
}

function releaseJob(job: { id: number; output_path: string }): void {
  clearFinishedJobs([job.id]);
  removeJobPartialOutput(job.output_path);
}

function removeTranslation(transcript: string, file: ConfirmedFile, written: string): boolean {
  const takenByNewTranscript = caseKey(file.path) === caseKey(written);
  const job = claimingJob(transcript, file);
  const fileGone = takenByNewTranscript || !fs.existsSync(file.path);
  if (!job) return fileGone;
  const fileRemovedFirst = fileGone || (unchanged(file) && deleteFile(file.path));
  if (!fileRemovedFirst) return false;
  releaseJob(job);
  return true;
}

const hasActiveJob = (transcript: string) =>
  db.prepare("SELECT 1 FROM jobs WHERE srt_path = ? AND status IN ('pending', 'translating')").get(transcript) !==
  undefined;

function removeTranscript(transcript: ConfirmedFile): boolean {
  if (hasActiveJob(transcript.path)) return false;
  if (fs.existsSync(transcript.path) && (!unchanged(transcript) || !deleteFile(transcript.path))) return false;
  forgetCleanup(transcript.path);
  const jobs = db
    .prepare("SELECT id, srt_path, output_path, status, source_track FROM jobs WHERE srt_path = ?")
    .all(transcript.path) as Array<{ id: number; srt_path: string; output_path: string; status: string }>;
  removeDeadJobs(jobs.filter(jobIsOver), "queue");
  return true;
}

function removedOrKeptOnError(name: string, remove: () => boolean): boolean {
  try {
    return remove();
  } catch (error) {
    logger.warn("system", `Kept ${name}: ${errorMessage(error)}`);
    return false;
  }
}

async function queueTranslations(video: string, transcript: string): Promise<number> {
  if (folderPolicy(MEDIA_DIR).leftAlone(video)) return 0;
  try {
    const { newJobs } = await scanFolder(true, { translate: { video, transcript } });
    if (newJobs > 0 && scanStartsQueue.enabled) setTimeout(() => runQueueSafely(), 100);
    return newJobs;
  } catch (error) {
    logger.warn("scan", `Translations of ${path.basename(video)} wait for the next scan: ${errorMessage(error)}`);
    return 0;
  }
}

export async function finishReplacement(
  video: string,
  written: string,
  { transcript, translations }: Replacement,
): Promise<TranscribeAgainOutcome> {
  const gone: string[] = [];
  const kept: string[] = [];
  for (const file of translations) {
    const name = path.basename(file.path);
    if (file.remove && removedOrKeptOnError(name, () => removeTranslation(transcript.path, file, written)))
      gone.push(name);
    else if (fs.existsSync(file.path)) kept.push(name);
  }
  const from = path.basename(transcript.path);
  if (
    caseKey(written) !== caseKey(transcript.path) &&
    !removedOrKeptOnError(from, () => removeTranscript(transcript))
  ) {
    kept.push(from);
  }
  const outcome = {
    from,
    to: path.basename(written),
    removed: gone,
    kept,
    queued: await queueTranslations(video, written),
  };
  logger.info(
    "system",
    `Transcribed ${path.basename(video)} again: ${outcome.from} → ${outcome.to}; removed ${gone.length ? gone.join(", ") : "no translation"}${kept.length ? `; kept ${kept.join(", ")}` : ""}`,
  );
  return outcome;
}
