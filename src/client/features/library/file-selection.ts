import type { Job } from "../../types";
import { canProbeEmbeddedSubtitles } from "../../../shared/embedded-subtitles";
import { inQueueOrder, type QueuePlace } from "../../../shared/queue-order";
import { fixableJobIds, rowJobs, type FileRow } from "./file-rows";
import { isManualTranscriptionBusy, type ManualTranscriptionProgress } from "./transcription-progress";

/** A batch can start a missing transcript, but must leave an existing or ambiguous source for individual review. */
export function transcribableVideos(
  rows: readonly FileRow[],
  progress: Record<string, ManualTranscriptionProgress>,
): string[] {
  return rows.flatMap(({ item }) => {
    const { videoPath, subtitles, intake } = item.file;
    if (!videoPath || subtitles.length || isManualTranscriptionBusy(progress[videoPath])) return [];
    if (intake && !["absent", "transcribe", "transcribe_and_translate"].includes(intake.action)) return [];
    return [videoPath];
  });
}

/** The picked videos whose container SubSmelt can take subtitle tracks from. */
export const extractableVideos = (rows: readonly FileRow[]): string[] =>
  rows.flatMap(({ item }) =>
    item.file.videoPath && canProbeEmbeddedSubtitles(item.file.videoPath) ? [item.file.videoPath] : [],
  );

/** What a selection of files acts on. */
export interface SelectionJobs {
  /** The picked files among those shown. */
  rows: FileRow[];
  /** Their languages' jobs that wait, in the order the queue runs them. */
  waiting: number[];
  /** Their languages' jobs that failed. */
  failed: number[];
  /** Their finished translations with flags a Fix of every kind clears. */
  fixable: number[];
}

/**
 * The picked files among those shown and their jobs that an action can
 * reach. A picked file the filters now hide is left out, so no action ever
 * reaches a file the person cannot see.
 */
export function selectionJobs(
  shown: readonly FileRow[],
  picked: ReadonlySet<string>,
  jobsById: ReadonlyMap<number, Job>,
  queue: ReadonlyMap<number, QueuePlace>,
): SelectionJobs {
  const rows = shown.filter((row) => picked.has(row.item.key));
  const pending = new Set<number>();
  const failed = new Set<number>();
  for (const row of rows) {
    for (const job of rowJobs(row, jobsById)) {
      if (job.status === "pending") pending.add(job.id);
      else if (job.status === "error") failed.add(job.id);
    }
  }
  return { rows, waiting: inQueueOrder(queue, pending), failed: [...failed], fixable: fixableJobIds(rows, jobsById) };
}

/** The files picked in one list: the folder, language, status and search shown. */
export interface Picks {
  view: string;
  keys: ReadonlySet<string>;
}

const NONE: ReadonlySet<string> = new Set();

/**
 * The picks that still hold for the list shown: none once the list changes,
 * and none of the files that have left it, so a list shown again, or a file
 * back in it with a new job, starts unpicked. Returns `picks` itself when
 * nothing changed.
 */
export function picksIn(picks: Picks, view: string, shown: readonly FileRow[]): Picks {
  if (picks.view !== view) return { view, keys: NONE };
  if (picks.keys.size === 0) return picks;
  const shownKeys = new Set(shown.map((row) => row.item.key));
  const kept = [...picks.keys].filter((key) => shownKeys.has(key));
  return kept.length === picks.keys.size ? picks : { view, keys: new Set(kept) };
}
