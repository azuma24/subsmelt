import path from "node:path";
import { folderPolicy, type FolderPolicy } from "./folder-settings.js";
import { databaseNow, listJobPathsAndStatuses } from "./db.js";
import { caseKey } from "./media-paths.js";
import { addIntakeSources, byNameLength, decideIntake } from "./scanner/intake.js";
import { LibraryIndex } from "./scanner/library-index.js";
import { planScan } from "./scanner/plan.js";
import { ScanScope } from "./scanner/scope.js";
import { planSources } from "./scanner/source-plans.js";
import { findTaskOutputs } from "./scanner/task-outputs.js";
import { mediaRelativePath, pathIsInScope, statMtimes, topFolderOf, walkMedia } from "./scanner/walk.js";
import type { SubtitleIntakeDecision } from "../shared/subtitle-intake.js";
import type { ScannedFile, ScanResult } from "../shared/scan.js";

export const MEDIA_DIR = process.env.MEDIA_DIR || "/media";

export function topFolder(file: string): string | null {
  return topFolderOf(path.resolve(MEDIA_DIR), file);
}

export type { ScannedFile, ScanResult };

interface ScanOptions {
  intake?: "preview" | "run";
  policy?: FolderPolicy;
  transcriptionAvailable?: boolean;
  signal?: AbortSignal;
  translateVideo?: string;
}

export interface LibraryWalk {
  draft(): ScanResult;
  /** Plans again without awaiting, so the job rows it reads are current when it writes. */
  commit(held?: ReadonlySet<string | null>): ScanResult;
}

export async function scanFolder(createJobs = true, options?: ScanOptions): Promise<ScanResult> {
  const walk = await walkLibrary(options);
  return createJobs ? walk.commit() : walk.draft();
}

export async function walkLibrary(options?: ScanOptions): Promise<LibraryWalk> {
  const signal = options?.signal;
  const translateVideo = options?.translateVideo ? path.resolve(options.translateVideo) : undefined;
  signal?.throwIfAborted();
  const scope = new ScanScope(MEDIA_DIR, options?.policy ?? folderPolicy(MEDIA_DIR), translateVideo);
  const walked = await walkMedia(MEDIA_DIR, signal);
  const index = new LibraryIndex(walked.files);
  const taskOutputs = findTaskOutputs(index.srtFiles, scope.outputDetectTasks);
  const sources = index.srtFiles.filter((srtPath) => !taskOutputs.has(caseKey(srtPath))).sort(byNameLength);
  const intake = options?.intake
    ? await decideIntake(scope, index, taskOutputs, {
        mode: options.intake,
        transcriptionAvailable: options.transcriptionAvailable === true && walked.errors.length === 0,
        signal,
      })
    : new Map<string, SubtitleIntakeDecision>();
  addIntakeSources(intake, sources, index);
  const sourcePlans = planSources(scope, index, sources, intake);
  // Only source subtitles without a video need their own modification time.
  const orphanMtimes = await statMtimes(
    sources.filter((file) => !sourcePlans.get(file)?.videoPath),
    signal,
  );
  // One stat per video, a few at a time, instead of a blocking stat each.
  const videoMtimes = await statMtimes(index.videoFiles, signal);
  const { jobRowMtimes, missingJobPaths, scannedAt } = await skippedJobRows(
    scope.mediaRoot,
    walked.skippedFolders,
    signal,
  );
  signal?.throwIfAborted();
  const library = {
    scope,
    walked,
    index,
    intake,
    sources: sourcePlans,
    videoMtimes,
    orphanMtimes,
    jobRowMtimes,
    missingJobPaths,
    scannedAt,
    signal,
  };
  return { draft: () => planScan(library, false), commit: (held) => planScan(library, true, held) };
}

/**
 * The Library still lists the jobs in a folder the walk skips (the YouTube
 * folder). Each row, keyed by its subtitle, is dated like a row elsewhere: by
 * its video (a download, dated to its YouTube upload), else by its subtitle.
 * The sources and outputs gone from disk are named, so a deleted download
 * leaves no row and a deleted translation is not shown as done. `scannedAt`
 * dates that evidence: a job changed since is not judged by it.
 */
async function skippedJobRows(
  mediaRoot: string,
  skippedFolders: string[],
  signal?: AbortSignal,
): Promise<{ jobRowMtimes: Map<string, number | null>; missingJobPaths: string[]; scannedAt: string }> {
  const scannedAt = databaseNow();
  const videoOf = new Map<string, string | null>();
  const outputs = new Set<string>();
  for (const job of listJobPathsAndStatuses()) {
    if (!pathIsInScope(mediaRelativePath(mediaRoot, job.srt_path), skippedFolders)) continue;
    videoOf.set(job.srt_path, videoOf.get(job.srt_path) ?? job.video_path);
    // A job still to run has no output yet: its absence says nothing.
    if (job.status === "done" || job.status === "skipped") outputs.add(job.output_path);
  }
  const videos = [...videoOf.values()].filter((video): video is string => video !== null);
  const jobFiles = new Set([...videoOf.keys(), ...outputs]);
  const mtimes = await statMtimes([...new Set([...videos, ...jobFiles])], signal);
  const rowMtime = (srtPath: string, video: string | null) =>
    (video === null ? null : mtimes.get(video)) ?? mtimes.get(srtPath) ?? null;
  return {
    jobRowMtimes: new Map([...videoOf].map(([srtPath, video]) => [srtPath, rowMtime(srtPath, video)])),
    missingJobPaths: [...jobFiles].filter((file) => mtimes.get(file) === null),
    scannedAt,
  };
}
