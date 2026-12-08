import path from "node:path";
import { databaseNow, listJobPathsAndStatuses } from "../db.js";
import type { LibraryIndex } from "./library-index.js";
import { mediaRelativePath, pathIsInScope, statMtimes, type WalkedFiles } from "./walk.js";

/** What the disk says about the jobs whose subtitle the walk did not list. */
export interface UnwalkedJobRows {
  /** Dates of those jobs' Library rows, keyed by subtitle: the video's, else the subtitle's. */
  jobRowMtimes: Map<string, number | null>;
  /** Their subtitles and finished outputs that are not on disk. */
  missingJobPaths: string[];
  /** The subtitles gone from a folder the walk read: a commit removes their finished jobs. */
  goneSources: Set<string>;
  /** When the jobs were read, on the clock of their `updated_at`: a job changed since is not judged. */
  scannedAt: string;
}

/**
 * Whether a file the walk did not list is really gone. A scan that could not
 * read every folder judges nothing. Otherwise the nearest folder above the
 * file that the walk read must hold something: an unmounted share is an empty
 * folder, and its files are not gone.
 */
function absenceJudge(mediaRoot: string, walked: WalkedFiles): (file: string) => boolean {
  if (walked.errors.length > 0) return () => false;
  const read = new Set([...walked.directories].map((dir) => path.resolve(dir)));
  const holding = new Set([...walked.files, ...walked.directories].map((entry) => path.dirname(path.resolve(entry))));
  return (file) => {
    let dir = path.dirname(path.resolve(file));
    while (!read.has(dir)) {
      const parent = path.dirname(dir);
      if (parent === dir || !dir.startsWith(mediaRoot)) return false;
      dir = parent;
    }
    return holding.has(dir);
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
  const mtimes = await statMtimes([...new Set([...videos, ...jobFiles])], signal);
  const rowMtime = (srtPath: string, video: string | null) =>
    (video === null ? null : mtimes.get(video)) ?? mtimes.get(srtPath) ?? null;
  const reallyGone = absenceJudge(mediaRoot, walked);
  const missingJobPaths = [...jobFiles].filter(
    (file) => mtimes.get(file) === null && (!inWalkedFolder.has(file) || reallyGone(file)),
  );
  return {
    jobRowMtimes: new Map([...videoOf].map(([srtPath, video]) => [srtPath, rowMtime(srtPath, video)])),
    missingJobPaths,
    goneSources: new Set(missingJobPaths.filter((file) => videoOf.has(file) && inWalkedFolder.has(file))),
    scannedAt,
  };
}
