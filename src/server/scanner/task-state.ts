import path from "node:path";
import type { TranslationTask } from "../config.js";
import { clearFinishedJobs, createJob, type JobTaskStatus, listJobTaskStatuses, resetJob } from "../db.js";
import { removeJobPartialOutput } from "../job-output.js";
import { logger } from "../logger.js";
import { caseKey } from "../media-paths.js";
import { findAnyCase, taskOutputName } from "../output-names.js";
import type { ScanTaskState } from "../../shared/scan.js";
import type { LibraryIndex } from "./library-index.js";
import type { SourcePlan } from "./source-plans.js";

type JobRow = JobTaskStatus;
export type OutputOwner = { srtPath: string; taskId: number };

/** Where one task's output for one subtitle is, and what the scan shows for it. */
export interface TaskState {
  outputPath: string;
  outputName: string;
  outputExists: boolean;
  status: ScanTaskState;
  jobId: number | null;
  /** Another subtitle's task that already translates to this output. */
  takenBy?: OutputOwner;
  /** A finished job whose output was deleted: a new task queues this job again. */
  requeue?: JobRow;
}

interface TaskOutput {
  path: string;
  exists: boolean;
  owner?: OutputOwner;
  owned: boolean;
}

const jobKey = (srtPath: string, taskId: number) => `${srtPath}\u0000${taskId}`;

/** The job rows one plan reads: each subtitle's jobs, and which subtitle and task own each output. */
export class ScanJobs {
  private readonly byTask: Map<string, JobRow>;
  private readonly tasksBySource = new Map<string, TranslationTask[]>();
  private readonly outputOwners = new Map<string, OutputOwner>();
  /** The jobs whose subtitle was deleted. They own nothing in this plan, and a commit removes them. */
  readonly gone: JobRow[] = [];

  constructor(
    tasksById: ReadonlyMap<number, TranslationTask>,
    sources: ReadonlyMap<string, SourcePlan>,
    disk: GoneSources,
  ) {
    // Read jobs after the filesystem awaits. A concurrent scan or one-off
    // translation may have queued a job since the walk began.
    const rows = listJobTaskStatuses().filter((job) => {
      if (!sourceDeleted(job, disk)) return true;
      this.gone.push(job);
      return false;
    });
    this.byTask = new Map(rows.map((job) => [jobKey(job.srt_path, job.task_id), job]));
    for (const job of rows) {
      const task = tasksById.get(job.task_id);
      if (task) {
        const jobbed = this.tasksBySource.get(job.srt_path) ?? [];
        jobbed.push(task);
        this.tasksBySource.set(job.srt_path, jobbed);
      }
      const key = caseKey(job.output_path);
      const active = job.status === "pending" || job.status === "translating";
      if (job.owns_output || (!this.outputOwners.has(key) && active)) {
        this.outputOwners.set(key, { srtPath: job.srt_path, taskId: job.task_id });
      }
    }
    // Existing jobs keep their destinations. Of new sources competing for a
    // destination, the shortest eligible name wins, then the first eligible task.
    for (const [srtPath, { effectiveTasks }] of sources) {
      for (const task of effectiveTasks) {
        const key = caseKey(path.join(path.dirname(srtPath), taskOutputName(srtPath, task)));
        if (!this.outputOwners.has(key)) this.outputOwners.set(key, { srtPath, taskId: task.id });
      }
    }
  }

  /**
   * The tasks a subtitle shows: the ones it translates for, then the ones it
   * already has a job for. Those always take their status from the job, so
   * they never create one.
   */
  shownTasks(srtPath: string, effectiveTasks: TranslationTask[]): TranslationTask[] {
    return [
      ...effectiveTasks,
      ...(this.tasksBySource.get(srtPath) ?? []).filter(
        (t) => !effectiveTasks.some((e: TranslationTask) => e.id === t.id),
      ),
    ];
  }

  /** One shown task's state; `translates` is whether the subtitle translates for it now. */
  taskState(index: LibraryIndex, srtPath: string, task: TranslationTask, translates: boolean): TaskState {
    const output = this.output(index, srtPath, task);
    const shown = { outputPath: output.path, outputName: path.basename(output.path), outputExists: output.exists };
    const job = this.byTask.get(jobKey(srtPath, task.id));
    const deleted = job !== undefined && outputDeleted(index, job, output, translates);
    if (job && !deleted) return { ...shown, status: job.status as ScanTaskState, jobId: job.id };
    if (output.exists) return { ...shown, status: "skipped", jobId: null };
    if (!output.owned && output.owner) return { ...shown, status: "skipped", jobId: null, takenBy: output.owner };
    return { ...shown, status: "new", jobId: null, ...(job && { requeue: job }) };
  }

  /** The name this task writes, or the file already there under an older spelling, and who owns it. */
  private output(index: LibraryIndex, srtPath: string, task: TranslationTask): TaskOutput {
    const writtenPath = path.join(path.dirname(srtPath), taskOutputName(srtPath, task));
    const existingPath = index.existingOutput(srtPath, task);
    const owner = this.outputOwners.get(caseKey(writtenPath));
    const owned = !owner || (owner.srtPath === srtPath && owner.taskId === task.id);
    const existingOwner = existingPath ? this.outputOwners.get(caseKey(existingPath)) : undefined;
    const exists = existingPath !== null && (!existingOwner || existingOwner.taskId === task.id);
    return { path: exists ? existingPath : writtenPath, exists, owner, owned };
  }
}

/** What the walk found about deleted subtitles, and when it read the jobs. */
export interface GoneSources {
  goneSources: ReadonlySet<string>;
  scannedAt: string;
}

/**
 * A job that will not run again whose subtitle was deleted stands for nothing:
 * it must not show as a translation or keep its output from a new subtitle of
 * the same video. A waiting or running job stays for the queue to answer, and
 * so does a failed folder translation, which extracts its subtitle again when
 * retried. A job changed since the walk read the disk is not judged by it.
 */
function sourceDeleted(job: JobRow, { goneSources, scannedAt }: GoneSources): boolean {
  const over =
    job.status === "done" || job.status === "skipped" || (job.status === "error" && job.source_track === null);
  return over && goneSources.has(job.srt_path) && (job.updated_at ?? "") < scannedAt;
}

/** Removes the jobs of deleted subtitles. Their translations, where still on disk, stay as files. */
export function removeGoneJobs(jobs: readonly JobRow[]): void {
  if (jobs.length === 0) return;
  const removed = clearFinishedJobs(jobs.map((job) => job.id));
  for (const job of jobs) removeJobPartialOutput(job.output_path);
  const names = jobs.slice(0, 5).map((job) => path.basename(job.srt_path));
  logger.info(
    "scan",
    `Removed ${removed} ${removed === 1 ? "job" : "jobs"} whose subtitle was deleted: ${names.join(", ")}${jobs.length > names.length ? ", …" : ""}`,
  );
}

/**
 * A finished job whose output is gone from disk (the person deleted a bad
 * translation) is translated again, as a new job would be: the job row must
 * not outlive the file it stands for.
 */
function outputDeleted(index: LibraryIndex, job: JobRow, output: TaskOutput, translates: boolean): boolean {
  return (
    (job.status === "done" || job.status === "skipped") &&
    !output.exists &&
    output.owned &&
    translates &&
    (index.scannedPath(job.output_path) ?? findAnyCase(job.output_path)) === null
  );
}

/** Queues a new task: its deleted output's job again, or a new job. The queued job's id, or null. */
export function startJob(
  state: TaskState,
  task: TranslationTask,
  srtPath: string,
  videoPath: string | null,
): number | null {
  const job = state.requeue;
  if (!job) {
    const result = createJob({
      task_id: task.id,
      srt_path: srtPath,
      output_path: state.outputPath,
      video_path: videoPath,
      status: "pending",
    });
    return result.changes > 0 ? Number(result.lastInsertRowid) : null;
  }
  const previousOutput = job.output_path;
  if (resetJob(job.id, state.outputPath) <= 0) return null;
  if (previousOutput !== state.outputPath) removeJobPartialOutput(previousOutput);
  logger.info("scan", `Job #${job.id} queued again: ${state.outputName} no longer exists`, job.id);
  return job.id;
}
