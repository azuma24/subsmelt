import fs from "node:fs";
import path from "node:path";
import { clearFinishedJobs, listOverJobsForOutput } from "./db.js";
import { folderMoveHoldingAny } from "./folder-move-lock.js";
import { removeJobPartialOutput } from "./job-output.js";
import { type LogCategory, logger } from "./logger.js";

/**
 * A job that will not run again on its own. A failed folder translation is
 * not one: it reads its subtitle from the video again when it is retried.
 */
export function jobIsOver(job: { status: string; source_track?: number | null }): boolean {
  return (
    job.status === "done" || job.status === "skipped" || (job.status === "error" && (job.source_track ?? null) === null)
  );
}

/**
 * Removes jobs that are over and whose subtitle was deleted, and returns how
 * many. Their translations, where still on disk, stay as files.
 */
export function removeDeadJobs(
  over: ReadonlyArray<{ id: number; srt_path: string; output_path: string }>,
  category: LogCategory,
): number {
  // A file of an unfinished folder move is in its other folder, not deleted.
  const jobs = over.filter((job) => !folderMoveHoldingAny([job.srt_path, job.output_path]));
  if (jobs.length === 0) return 0;
  const removed = clearFinishedJobs(jobs.map((job) => job.id));
  for (const job of jobs) removeJobPartialOutput(job.output_path);
  const names = jobs.slice(0, 5).map((job) => path.basename(job.srt_path));
  logger.info(
    category,
    `Removed ${removed} ${removed === 1 ? "job" : "jobs"} whose subtitle was deleted: ${names.join(", ")}${jobs.length > names.length ? ", …" : ""}`,
  );
  return removed;
}

/**
 * Whether a file is certainly not on disk, under any spelling: its folder was
 * listed, holds something, and does not name it. A folder that is absent,
 * empty or cannot be read is a disk that is missing or misbehaving (an
 * unmounted share is an empty folder), and says nothing about its files.
 */
function certainlyAbsent(file: string): boolean {
  const wanted = path.basename(file).toLowerCase();
  try {
    const entries = fs.readdirSync(path.dirname(file));
    return entries.length > 0 && !entries.some((entry) => entry.toLowerCase() === wanted);
  } catch {
    return false;
  }
}

/**
 * Clears the way to an output path for a job about to take it. A job that is
 * over, whose subtitle was deleted and whose output is not on disk, stands
 * for nothing, yet still holds the output. It is removed here, as a scan
 * removes it, so a new transcript of the same video is translated at once:
 * before the next scan, and in the folders no scan removes jobs from (the
 * YouTube folder, excluded folders). A job whose output is on disk stays.
 */
export function removeDeadJobsFor(outputPath: string): void {
  const dead = listOverJobsForOutput(outputPath).filter(
    (job) => jobIsOver(job) && certainlyAbsent(job.srt_path) && certainlyAbsent(job.output_path),
  );
  removeDeadJobs(dead, "queue");
}
