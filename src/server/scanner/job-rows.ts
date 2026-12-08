import path from "node:path";
import { databaseNow, listJobPathsAndStatuses } from "../db.js";
import type { LibraryIndex } from "./library-index.js";
import { mediaRelativePath, pathIsInScope, sightFiles, type WalkedFiles } from "./walk.js";

/** What the disk says about the jobs whose subtitle the walk did not list. */
export interface UnwalkedJobRows {
  /** Dates of those jobs' Library rows, keyed by subtitle: the video's, else the subtitle's. */
  jobRowMtimes: Map<string, number | null>;
  /** Their subtitles and finished outputs that are not on disk: these rows are not shown. */
  missingJobPaths: string[];
  /** The subtitles deleted from a folder the walk read that still holds something: a commit removes their finished jobs. */
  goneSources: Set<string>;
  /** When the jobs were read, on the clock of their `updated_at`: a job changed since is not judged. */
  scannedAt: string;
}

/** What the walk can say about a file it did not list and a stat did not find. */
interface AbsenceJudge {
  /** The file's own folder was read and holds something: the file was deleted. */
  deleted(file: string): boolean;
  /** The nearest folder above the file that was read holds something: enough to hide a row, not to remove a job. */
  notShown(file: string): boolean;
}

/**
 * A scan that could not read every folder judges nothing. A folder that was
 * read but holds nothing is what an unmounted share looks like, and a folder
 * that is absent beside its neighbours is what a wrong or half-attached disk
 * looks like: neither says a file in it was deleted. The folders the walk
 * skips (the YouTube folder, excluded folders) are never read, so nothing in
 * them counts as deleted.
 */
function absenceJudge(mediaRoot: string, walked: WalkedFiles): AbsenceJudge {
  if (walked.errors.length > 0) return { deleted: () => false, notShown: () => false };
  const read = new Set([...walked.directories].map((dir) => path.resolve(dir)));
  const holding = new Set([...walked.files, ...walked.directories].map((entry) => path.dirname(path.resolve(entry))));
  return {
    deleted: (file) => holding.has(path.dirname(path.resolve(file))),
    notShown: (file) => {
      let dir = path.dirname(path.resolve(file));
      while (!read.has(dir)) {
        const parent = path.dirname(dir);
        if (parent === dir || !dir.startsWith(mediaRoot)) return false;
        dir = parent;
      }
      return holding.has(dir);
    },
  };
}

/**
 * The Library lists jobs whose subtitle the walk did not list: those in a
 * folder the walk skips (the YouTube folder), and those whose subtitle was
 * deleted. Each row, keyed by its subtitle, is dated like a row elsewhere: by
 * its video (a download, dated to its YouTube upload), else by its subtitle.
 * The sources and outputs gone from disk are named, so a deleted subtitle
 * leaves no row and a deleted translation is not shown as done.
 */
export async function unwalkedJobRows(
  mediaRoot: string,
  walked: WalkedFiles,
  index: LibraryIndex,
  signal?: AbortSignal,
): Promise<UnwalkedJobRows> {
  const scannedAt = databaseNow();
  const videoOf = new Map<string, string | null>();
  const outputs = new Set<string>();
  const inWalkedFolder = new Set<string>();
  for (const job of listJobPathsAndStatuses()) {
    const skipped = pathIsInScope(mediaRelativePath(mediaRoot, job.srt_path), walked.skippedFolders);
    if (!skipped && index.scannedPath(job.srt_path) !== null) continue;
    videoOf.set(job.srt_path, videoOf.get(job.srt_path) ?? job.video_path);
    if (!skipped) inWalkedFolder.add(job.srt_path);
    // A job still to run has no output yet: its absence says nothing.
    if (job.status === "done" || job.status === "skipped") {
      outputs.add(job.output_path);
      if (!skipped) inWalkedFolder.add(job.output_path);
    }
  }
  const videos = [...videoOf.values()].filter((video): video is string => video !== null);
  const jobFiles = new Set([...videoOf.keys(), ...outputs]);
  const sightings = await sightFiles([...new Set([...videos, ...jobFiles])], signal);
  const mtime = (file: string) => {
    const seen = sightings.get(file);
    return typeof seen === "number" ? seen : null;
  };
  const rowMtime = (srtPath: string, video: string | null) => (video === null ? null : mtime(video)) ?? mtime(srtPath);
  const judge = absenceJudge(mediaRoot, walked);
  const absent = [...jobFiles].filter((file) => sightings.get(file) === "absent");
  return {
    jobRowMtimes: new Map([...videoOf].map(([srtPath, video]) => [srtPath, rowMtime(srtPath, video)])),
    missingJobPaths: absent.filter((file) => !inWalkedFolder.has(file) || judge.notShown(file)),
    goneSources: new Set(absent.filter((file) => videoOf.has(file) && judge.deleted(file))),
    scannedAt,
  };
}
