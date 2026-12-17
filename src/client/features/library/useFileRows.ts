import { useMemo } from "react";
import type { Job, ScannedFile } from "../../types";
import { queueOrder } from "../../../shared/queue-order";
import type { TranslationBatch } from "../../../shared/translation-batches";
import { openingStatus, type DashboardParams, type FileSort } from "./dashboard-params";
import {
  fileRows,
  rowLanguages,
  rowsForLanguage,
  rowsInScope,
  rowsWithState,
  sortRows,
  stateCounts,
} from "./file-rows";
import { folderStats } from "./folder-scope";
import { libraryItems } from "./library-model";
import type { ManualTranscriptionProgress } from "./transcription-progress";

interface FileRowsInput {
  /** The scan's files; undefined until it answers. */
  files: ScannedFile[] | undefined;
  /** The scan's dates for the rows of jobs in folders it skips. */
  jobRowMtimes: Readonly<Record<string, number | null>> | undefined;
  /** The scan's subtitles and outputs of those jobs that are gone from disk. */
  missingJobPaths: readonly string[] | undefined;
  /** When the scan read the jobs: `missingJobPaths` judges only jobs unchanged since. */
  scannedAt: string | undefined;
  jobs: Job[];
  batches: TranslationBatch[];
  mediaDir: string;
  params: DashboardParams;
  /** The order shown: the link's sort, else the one last picked in the folder. */
  sort: FileSort;
  query: string;
  /** Job statuses failed to load: no file has a known state. */
  statusesUnavailable: boolean;
  progress: Record<string, ManualTranscriptionProgress>;
}

/**
 * The Library's one source of rows and counts: every file with its jobs
 * joined on, then the folder, language, search and status filters. The
 * header, the folder sidebar, the status chips and the list all read from
 * here. Folder totals count every file; the chips count what the filters show.
 */
export function useFileRows({
  files,
  jobRowMtimes,
  missingJobPaths,
  scannedAt,
  jobs,
  batches,
  mediaDir,
  params,
  sort,
  query,
  statusesUnavailable,
  progress,
}: FileRowsInput) {
  const jobsById = useMemo(() => new Map(jobs.map((job) => [job.id, job])), [jobs]);
  // Places count the whole queue, not only the folder shown: #1 is the job that runs next anywhere.
  const queue = useMemo(() => {
    const paused = batches.filter((batch) => batch.state === "paused");
    return queueOrder(jobs, new Set(paused.map((batch) => batch.id)));
  }, [jobs, batches]);
  const rows = useMemo(
    () => fileRows(libraryItems(files ?? [], jobs, mediaDir, jobRowMtimes, missingJobPaths, scannedAt), jobsById),
    [files, jobs, jobsById, mediaDir, jobRowMtimes, missingJobPaths, scannedAt],
  );
  // Until the scan answers, rows hold only jobs: no total is shown rather than a partial one.
  const stats = useMemo(() => (files === undefined ? undefined : folderStats(rows)), [rows, files]);
  const folderRows = useMemo(() => rowsInScope(rows, params.folder, ""), [rows, params.folder]);
  const languages = useMemo(() => rowLanguages(folderRows), [folderRows]);
  // Without job statuses no language has a known state to show files by.
  const language = statusesUnavailable ? "" : params.language;
  const inFolder = useMemo(() => rowsForLanguage(folderRows, language), [folderRows, language]);
  const inView = useMemo(() => rowsInScope(inFolder, "", query), [inFolder, query]);
  const counts = useMemo(() => stateCounts(inView, progress), [inView, progress]);
  const status = openingStatus(params.status, query ? stateCounts(inFolder).queue : counts.queue);
  const attentionProgress = status === "attention" ? progress : undefined;
  // Without job statuses a file's state is unknown: list every file in view.
  const shown = useMemo(
    () => sortRows(statusesUnavailable ? inView : rowsWithState(inView, status, attentionProgress), sort),
    [inView, status, sort, statusesUnavailable, attentionProgress],
  );
  return { jobsById, queue, rows, stats, inFolder, languages, counts, status, shown };
}
