import type { Job, ScannedFile, TaskStatus } from "../../types";
import type { FolderSettingsView } from "../folders/folder-model";
import { getTaskStatus } from "./task-status";

/** What one target language of one subtitle looks like to the person. */
export type LanguageState = "done" | "missing" | "queued" | "translating" | "error";

/** Scan and job statuses → language state. "skipped" means the target file
 *  already exists (found on disk, or written by a sibling subtitle). */
const LANGUAGE_STATE: Record<string, LanguageState> = {
  done: "done",
  skipped: "done",
  new: "missing",
  pending: "queued",
  translating: "translating",
  error: "error",
};

export function languageState(status: string): LanguageState {
  return LANGUAGE_STATE[status] ?? "missing";
}

/** A video or an orphan subtitle, as the Library lists it. */
export interface LibraryItem {
  /** videoPath, or the subtitle path for an orphan subtitle. */
  key: string;
  kind: "video" | "subtitle";
  name: string;
  /** Folder relative to the media root; "" is the root itself. */
  folder: string;
  file: ScannedFile;
}

export function skippedWithoutVideo(item: LibraryItem, folders: FolderSettingsView): boolean {
  return (
    item.kind === "subtitle" && !folders.isLoading && !folders.error && !folders.resolve(item.folder).withoutVideo.value
  );
}

/** The scan found a reason it could not use a source, rather than a source or an automatic next step. */
export function intakeIssue({ intake }: ScannedFile) {
  if (!intake || ["sidecar", "imported", "embedded", "transcribe", "transcribe_and_translate"].includes(intake.action))
    return null;
  return intake.action;
}

function normalize(path: string): string {
  return path.replace(/\\/g, "/");
}

export function relativeFolder(filePath: string, mediaDir: string): string {
  const path = normalize(filePath);
  const root = normalize(mediaDir).replace(/\/+$/, "");
  const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  if (dir === root) return "";
  return dir.startsWith(`${root}/`) ? dir.slice(root.length + 1) : dir;
}

export function toLibraryItems(files: ScannedFile[], mediaDir: string): LibraryItem[] {
  return files.flatMap((file): LibraryItem[] => {
    const key = file.videoPath ?? file.subtitles[0]?.srtPath;
    if (!key) return [];
    return [
      {
        key,
        kind: file.videoPath ? "video" : "subtitle",
        name: file.videoName ?? file.subtitles[0].srtName,
        folder: relativeFolder(key, mediaDir),
        file,
      },
    ];
  });
}

const baseName = (path: string) => normalize(path).split("/").pop() ?? path;

const finished = (job: Job) => job.status === "done" || job.status === "skipped";

/** A job's language as the scan would list it: a finished job whose output is gone reads new, without its job. */
function jobTask(job: Job, gone: (job: Job, path: string) => boolean): TaskStatus {
  const outputGone = gone(job, job.output_path);
  return {
    taskId: job.task_id,
    targetLang: job.target_lang,
    langCode: job.lang_code,
    outputPath: job.output_path,
    outputName: baseName(job.output_path),
    status: outputGone ? "new" : (job.status as TaskStatus["status"]),
    jobId: outputGone ? null : job.id,
    translatedTitle: null,
    outputExists: job.status === "done" && !outputGone,
  };
}

/**
 * The scan's files with every job on them, as the Library lists them. A job
 * the scan has not seen (queued since, a batch reading a video's own track, a
 * Convert upload) joins its subtitle, else its video, else stands as a
 * subtitle file of its own, so no job is left without a row. Those rows are
 * dated by `jobRowMtimes`, and `missingJobPaths` keeps them true to the disk:
 * a finished or failed job whose subtitle is gone has no row, in any folder.
 * That evidence is as old as `scannedAt`, so it judges only a job unchanged
 * since: one re-translated after the scan has written its file again.
 */
export function libraryItems(
  files: ScannedFile[],
  jobs: readonly Job[],
  mediaDir: string,
  jobRowMtimes: Readonly<Record<string, number | null>> = {},
  missingJobPaths: readonly string[] = [],
  scannedAt = "",
): LibraryItem[] {
  const missing = new Set(missingJobPaths);
  const judged = (job: Job, path: string) => (job.updated_at ?? "") < scannedAt && missing.has(path);
  const gone = (job: Job, path: string) => finished(job) && judged(job, path);
  // As the scan removes it: a failed job too, unless it reads its subtitle from the video when retried.
  const sourceGone = (job: Job) =>
    (finished(job) || (job.status === "error" && (job.source_track ?? null) === null)) && judged(job, job.srt_path);
  const seen = new Set(files.flatMap((file) => file.subtitles.flatMap((sub) => sub.tasks.map((task) => task.jobId))));
  const unseen = new Map<string, Job[]>();
  for (const job of jobs) {
    if (seen.has(job.id) || sourceGone(job)) continue;
    unseen.set(job.srt_path, [...(unseen.get(job.srt_path) ?? []), job]);
  }
  if (unseen.size === 0) return toLibraryItems(files, mediaDir);

  // The scan lists a finished job's language as new once its output is gone from disk.
  const outputGone = (job: Job, tasks: TaskStatus[]) =>
    (job.status === "done" || job.status === "skipped") &&
    tasks.some((task) => task.taskId === job.task_id && task.status === "new" && task.jobId === null);
  const withTasks = (tasks: TaskStatus[], jobs: Job[]) => {
    const added = jobs.filter((job) => !outputGone(job, tasks));
    return [
      ...tasks.filter((task) => !added.some((job) => job.task_id === task.taskId)),
      ...added.map((job) => jobTask(job, gone)),
    ];
  };
  const joined = files.map((file) => {
    if (!file.subtitles.some((sub) => unseen.has(sub.srtPath))) return file;
    return {
      ...file,
      subtitles: file.subtitles.map((sub) => {
        const added = unseen.get(sub.srtPath);
        if (!added) return sub;
        unseen.delete(sub.srtPath);
        return { ...sub, tasks: withTasks(sub.tasks, added) };
      }),
    };
  });
  const byVideo = new Map(joined.flatMap((file, i) => (file.videoPath ? [[file.videoPath, i] as const] : [])));
  for (const [srtPath, added] of unseen) {
    const subtitle = { srtPath, srtName: baseName(srtPath), tasks: added.map((job) => jobTask(job, gone)) };
    const video = byVideo.get(added[0].video_path ?? "");
    if (video === undefined)
      joined.push({
        videoPath: null,
        videoName: null,
        videoMtime: null,
        subtitleMtime: jobRowMtimes[srtPath] ?? null,
        subtitles: [subtitle],
      });
    else joined[video] = { ...joined[video], subtitles: [...joined[video].subtitles, subtitle] };
  }
  return toLibraryItems(joined, mediaDir);
}

export function itemTasks(item: LibraryItem): TaskStatus[] {
  return item.file.subtitles.flatMap((sub) => sub.tasks);
}

// The job a person most likely wants when opening a file's jobs: what failed, then what is moving.
const JOB_RELEVANCE = ["error", "translating", "pending"];

/** The file's most relevant job (error, translating, pending, else the newest), or null when it has none. */
export function relevantJobId(item: LibraryItem, jobsById: Map<number, Job>): number | null {
  const jobs = itemTasks(item).flatMap((task) => {
    const job = task.jobId === null ? undefined : jobsById.get(task.jobId);
    return job ? [job] : [];
  });
  for (const status of JOB_RELEVANCE) {
    const match = jobs.find((job) => job.status === status);
    if (match) return match.id;
  }
  return jobs.length === 0 ? null : Math.max(...jobs.map((job) => job.id));
}

// Which state a language shows when several source subtitles disagree: what is moving first, done last.
const CHIP_PRIORITY = ["translating", "pending", "error", "new", "done", "skipped"];
const chipRank = (status: string) => {
  const rank = CHIP_PRIORITY.indexOf(status);
  return rank === -1 ? CHIP_PRIORITY.indexOf("new") : rank;
};

/**
 * One chip per target language of a file, in the order the languages were
 * set up. Every source subtitle of a video translates into the same output,
 * so a language listed once per source only repeats itself; the chip shows
 * its most pressing state across them.
 */
export function itemLanguageChips(
  item: LibraryItem,
  jobsById: Map<number, Job>,
): { task: TaskStatus; status: string }[] {
  const byTask = new Map<number, { task: TaskStatus; status: string }>();
  for (const task of itemTasks(item)) {
    const status = getTaskStatus(task, jobsById);
    const current = byTask.get(task.taskId);
    if (!current || chipRank(status) < chipRank(current.status)) byTask.set(task.taskId, { task, status });
  }
  return [...byTask.values()].sort((a, b) => a.task.taskId - b.task.taskId);
}
