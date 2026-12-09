import fs from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { translationStatus } from "../shared/jobs.js";
import { type QualityReport, type QualityTally, tallyOf } from "../shared/quality.js";
import { getTask } from "./config.js";
import db, { getJob, getJobOutputOwner, type JobRow } from "./db.js";
import { errorMessage } from "./errors.js";
import { type FolderPolicy, folderPolicy } from "./folder-settings.js";
import { logger } from "./logger.js";
import { MEDIA_DIR } from "./scanner.js";
import { broadcast } from "./sse.js";
import { assertMediaPathAllowed } from "./transcription-client.js";
import { assessDocument, jobQualityLanguage, qualityFormat } from "./translator/quality-file.js";
import { readSubtitleFileText } from "./translator/utils.js";

/**
 * Each finished translation keeps the count of its quality flags on its job,
 * so the Library can show which files need a look without reading them all.
 * Every writer of a finished output recounts it here; the preview, which
 * counts anyway, stores what it found; and the outputs nothing has counted
 * yet are counted in the background while the list is open.
 */

type CountedJob = Pick<JobRow, "id" | "task_id" | "srt_path" | "output_path">;

/** The quality checks of the folder the job's source is in, as FolderPolicy resolves them. */
const checksFor = (job: Pick<JobRow, "srt_path">, folders: FolderPolicy = folderPolicy(MEDIA_DIR)): boolean =>
  folders.qualityOptions(job.srt_path).qualityChecks;

/** The job's stored count, as the list shows it: none while its folder's checks are off. */
export function shownTally(
  job: Pick<JobRow, "quality_flagged" | "quality_fixable">,
  checks: boolean,
): QualityTally | null {
  const { quality_flagged: flagged, quality_fixable: fixable } = job;
  return checks && flagged !== null && fixable !== null ? { flagged, fixable } : null;
}

/** Stores a count, or clears it with null. updated_at stays: the Library dates a job's files by it, and a count changes no file. */
export function storeQualityTally(jobId: number, tally: QualityTally | null): void {
  const flagged = tally?.flagged ?? null;
  const fixable = tally?.fixable ?? null;
  db.prepare(
    "UPDATE jobs SET quality_flagged = ?, quality_fixable = ? WHERE id = ? AND (quality_flagged IS NOT ? OR quality_fixable IS NOT ?)",
  ).run(flagged, fixable, jobId, flagged, fixable);
}

/** What a finished job's preview found, kept as its count: none unless the checks read the file. */
export function storePreviewTally(jobId: number, report: QualityReport): void {
  storeQualityTally(jobId, report.status === "checked" ? tallyOf(report.counts) : null);
}

/**
 * Counts the job's output as it is now (`content` when the caller has just
 * written it) and stores the count. With the checks off in its folder
 * (`checks` when the caller already knows), or an output they do not cover or
 * cannot find, the count is cleared instead, so nothing stale shows when they
 * are turned on again. True when a count was stored. Never throws: a count is
 * not worth failing a translation or an edit over.
 */
export function recountQuality(job: CountedJob, given: { content?: string; checks?: boolean } = {}): boolean {
  try {
    const tally = (given.checks ?? checksFor(job)) ? countOutput(job, given.content) : null;
    storeQualityTally(job.id, tally);
    return tally !== null;
  } catch (error) {
    logger.warn("translate", `Could not count the quality flags: ${errorMessage(error)}`, job.id);
    return false;
  }
}

/** Recounts the finished translation that owns `outputPath`, after a writer outside the job's own changed the file. */
export function recountOutputOwner(outputPath: string): void {
  const owner = getJobOutputOwner(outputPath);
  const job = owner && getJob(owner.id);
  if (job && translationStatus(job) === "done") recountQuality(job);
}

function countOutput(job: CountedJob, content: string | undefined): QualityTally | null {
  const format = qualityFormat(job.output_path);
  if (!format) return null;
  if (content === undefined) {
    const outputPath = assertMediaPathAllowed(job.output_path, MEDIA_DIR);
    if (!fs.existsSync(outputPath)) return null;
    content = readSubtitleFileText(outputPath);
  }
  return tallyOf(assessDocument(content, format, jobQualityLanguage(getTask(job.task_id))).counts);
}

const waiting = new Set<number>();
/** Outputs this process found it cannot count, such as a file gone from disk; a restart tries them again. */
const uncountable = new Set<number>();
let draining = false;

const needsCount = (job: JobRow) =>
  translationStatus(job) === "done" &&
  job.quality_flagged === null &&
  qualityFormat(job.output_path) !== undefined &&
  !uncountable.has(job.id);

/**
 * Counts, in the background, the finished translations in `jobs` that have no
 * count: those finished before counts were kept, or while the checks were off.
 * One file a turn of the event loop, so the server keeps answering; the list
 * is told to refresh once the pass has counted any.
 */
export function countUncounted(jobs: readonly JobRow[]): void {
  const folders = folderPolicy(MEDIA_DIR);
  for (const job of jobs) if (needsCount(job) && checksFor(job, folders)) waiting.add(job.id);
  if (!draining && waiting.size > 0)
    drain().catch((error) => logger.warn("translate", `Counting quality flags stopped: ${errorMessage(error)}`));
}

async function drain(): Promise<void> {
  draining = true;
  let counted = 0;
  try {
    for (const id of waiting) {
      waiting.delete(id);
      await nextTurn();
      const job = getJob(id);
      // The checks may have gone off in its folder since the list asked.
      if (!job || !needsCount(job) || !checksFor(job)) continue;
      if (recountQuality(job, { checks: true })) counted++;
      else uncountable.add(id);
    }
  } finally {
    draining = false;
  }
  if (counted > 0) broadcast("quality:counted", { counted });
}
