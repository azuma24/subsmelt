import type { Job, TaskStatus } from "../../types";
import type { FileSort, StatusFilter } from "./dashboard-params";
import { type FlagCounts, jobFlagCounts } from "./flag-counts";
import { folderInScope } from "./folder-scope";
import { intakeIssue, itemLanguageChips, itemTasks, languageState, type LibraryItem } from "./library-model";
import { isManualTranscriptionBusy, type ManualTranscriptionProgress } from "./transcription-progress";

/** What a file needs next, in the order the status chips list them. Every file is in at most one. */
export const FILE_STATES = ["error", "queue", "needsTranscription", "notQueued", "manual", "done"] as const;
export type FileState = (typeof FILE_STATES)[number];

/** One target language of a file and its status, the most pressing across the file's subtitles. */
export interface LanguageStatus {
  task: TaskStatus;
  status: string;
  /** What its finished translation has to look at; null when nothing, or while it is not finished. */
  flags: FlagCounts | null;
}

/** One Library row: a file, its languages, and its state; null when no language applies to it. */
export interface FileRow {
  item: LibraryItem;
  languages: LanguageStatus[];
  state: FileState | null;
}

/** Files per state, and the files that need a look, whatever their state. */
export type StateCounts = Record<StatusFilter, number>;

const compareText = (a: string, b: string) => a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * A failure needs someone first, then work under way. Work nobody started is
 * the folder's to start unless the folder is left alone. Done means every
 * language is there.
 */
function fileState(item: LibraryItem, languages: LanguageStatus[]): FileState | null {
  const states = new Set(languages.map(({ status }) => languageState(status)));
  if (states.has("error")) return "error";
  if (states.has("queued") || states.has("translating")) return "queue";
  const untranscribed = item.kind === "video" && item.file.subtitles.length === 0;
  if ((untranscribed || states.has("missing")) && item.file.leftAlone) return "manual";
  if (untranscribed) return "needsTranscription";
  if (states.has("missing")) return "notQueued";
  return states.has("done") ? "done" : null;
}

export function fileRows(items: LibraryItem[], jobsById: Map<number, Job>): FileRow[] {
  return items.map((item) => {
    const languages = itemLanguageChips(item, jobsById).map(({ task, status }) => ({
      task,
      status,
      flags: languageState(status) === "done" && task.jobId !== null ? jobFlagCounts(jobsById.get(task.jobId)) : null,
    }));
    return { item, languages, state: fileState(item, languages) };
  });
}

/** A finished translation of the file has open review flags or quality flags. */
const needsLook = (row: FileRow) => row.languages.some(({ flags }) => flags !== null);

type Progress = Readonly<Record<string, ManualTranscriptionProgress>>;

/** Count a file once even when a failed translation and a flagged one share it. */
function needsAttention(row: FileRow, progress: Progress, flagged = needsLook(row)): boolean {
  if (row.state === "error" || flagged) return true;
  const { videoPath, intake, subtitles } = row.item.file;
  const speech = videoPath ? progress[videoPath] : undefined;
  if (isManualTranscriptionBusy(speech)) return false;
  if (speech?.stage === "failed" && !subtitles.length) return true;
  if (intake?.action === "settling") return false;
  if (row.state === null) return true;
  // When a scan already found an embedded track or plans to transcribe, no decision is needed.
  return row.state === "needsTranscription" && (!intake || intakeIssue(row.item.file) !== null);
}

export function stateCounts(rows: readonly FileRow[], progress: Progress = {}): StateCounts {
  const counts: StateCounts = {
    all: rows.length,
    attention: 0,
    error: 0,
    queue: 0,
    needsTranscription: 0,
    notQueued: 0,
    manual: 0,
    done: 0,
    needsLook: 0,
  };
  for (const row of rows) {
    if (row.state) counts[row.state]++;
    const flagged = needsLook(row);
    if (flagged) counts.needsLook++;
    if (needsAttention(row, progress, flagged)) counts.attention++;
  }
  return counts;
}

/** A target language a file can be shown by. */
export interface LanguageOption {
  code: string;
  name: string;
}

/** The target languages on these rows, one per code, in the order they were set up. */
export function rowLanguages(rows: readonly FileRow[]): LanguageOption[] {
  const byCode = new Map<string, LanguageOption & { taskId: number }>();
  for (const { languages } of rows) {
    for (const { task } of languages) {
      if (!byCode.has(task.langCode))
        byCode.set(task.langCode, { code: task.langCode, name: task.targetLang || task.langCode, taskId: task.taskId });
    }
  }
  return [...byCode.values()]
    .sort((a, b) => a.taskId - b.taskId || compareText(a.code, b.code))
    .map(({ code, name }) => ({ code, name }));
}

/**
 * The rows that have the language `code`, each narrowed to that language and
 * in the state it alone gives the file: "Failed" then lists the files whose
 * Japanese failed, whatever their other languages did. "" keeps every row.
 */
export function rowsForLanguage(rows: readonly FileRow[], code: string): FileRow[] {
  if (code === "") return [...rows];
  return rows.flatMap(({ item, languages }) => {
    const chosen = languages.filter(({ task }) => task.langCode === code);
    return chosen.length === 0 ? [] : [{ item, languages: chosen, state: fileState(item, chosen) }];
  });
}

/**
 * The live jobs on a row's languages, every source subtitle's included. A row
 * a language filter narrowed has that language's jobs only.
 */
export function rowJobs({ item, languages }: FileRow, jobsById: ReadonlyMap<number, Job>): Job[] {
  const taskIds = new Set(languages.map(({ task }) => task.taskId));
  return itemTasks(item).flatMap((task) => {
    const job = task.jobId === null || !taskIds.has(task.taskId) ? undefined : jobsById.get(task.jobId);
    return job ? [job] : [];
  });
}

/** The finished translations the rows show with flags a Fix of every kind clears, one job per language chip. */
export function fixableJobIds(rows: readonly FileRow[], jobsById: ReadonlyMap<number, Job>): number[] {
  const ids = new Set<number>();
  for (const { languages } of rows) {
    for (const { task, flags } of languages) {
      const job = flags && task.jobId !== null ? jobsById.get(task.jobId) : undefined;
      if (job && (job.quality_tally?.fixable ?? 0) > 0) ids.add(job.id);
    }
  }
  return [...ids];
}

export function rowsWithState(rows: readonly FileRow[], state: StatusFilter, progress: Progress = {}): FileRow[] {
  if (state === "all") return [...rows];
  if (state === "attention") return rows.filter((row) => needsAttention(row, progress));
  return rows.filter(state === "needsLook" ? needsLook : (row) => row.state === state);
}

/** The rows in `folder` (subfolders included; "" is the whole library) whose path holds every word of `query`. */
export function rowsInScope(rows: readonly FileRow[], folder: string, query: string): FileRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    if (!folderInScope(row.item.folder, folder)) return false;
    const path = row.item.key.toLowerCase();
    return words.every((word) => path.includes(word));
  });
}

const byNameThenPath = (a: FileRow, b: FileRow) =>
  compareText(a.item.name, b.item.name) || compareText(a.item.key, b.item.key);

function modified(row: FileRow): number | null {
  const value = row.item.kind === "video" ? row.item.file.videoMtime : row.item.file.subtitleMtime;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A sorted copy; files with no known date go last either way. */
export function sortRows(rows: readonly FileRow[], sort: FileSort): FileRow[] {
  return [...rows].sort((a, b) => {
    if (sort === "name-asc") return byNameThenPath(a, b);
    if (sort === "name-desc") return -compareText(a.item.name, b.item.name) || compareText(a.item.key, b.item.key);
    const [at, bt] = [modified(a), modified(b)];
    if (at === null || bt === null) return at === bt ? byNameThenPath(a, b) : at === null ? 1 : -1;
    return (sort === "date-asc" ? at - bt : bt - at) || byNameThenPath(a, b);
  });
}
