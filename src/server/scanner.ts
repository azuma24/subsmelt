import path from "node:path";
import { folderMoveCount, folderMoveRunning, untilNoFolderMove } from "./folder-move-lock.js";
import { folderPolicy, type FolderPolicy } from "./folder-settings.js";
import { caseKey } from "./media-paths.js";
import { addIntakeSources, byNameLength, decideIntake } from "./scanner/intake.js";
import { unwalkedJobRows } from "./scanner/job-rows.js";
import { LibraryIndex } from "./scanner/library-index.js";
import { planScan } from "./scanner/plan.js";
import { ScanScope, type TranscriptHandoff } from "./scanner/scope.js";
import { planSources } from "./scanner/source-plans.js";
import { findTaskOutputs } from "./scanner/task-outputs.js";
import { planTracks, type TrackPlans } from "./scanner/tracks.js";
import { statMtimes, topFolderOf, walkMedia } from "./scanner/walk.js";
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
  /** Limits the scan to one video and the transcript just written for it. */
  translate?: TranscriptHandoff;
}

export interface LibraryWalk {
  draft(): ScanResult;
  /** Plans again without awaiting, so the job rows it reads are current when it writes. */
  commit(held?: ReadonlySet<string | null>): ScanResult;
}

export async function scanFolder(createJobs = true, options?: ScanOptions): Promise<ScanResult> {
  if (!createJobs) return (await walkLibrary(options)).draft();
  // A walk that a folder move overlapped saw files at paths they have left: jobs come from a walk made after it.
  for (;;) {
    if (folderMoveRunning()) await untilNoFolderMove();
    const moves = folderMoveCount();
    const walk = await walkLibrary(options);
    if (!folderMoveRunning() && moves === folderMoveCount()) return walk.commit();
  }
}

export async function walkLibrary(options?: ScanOptions): Promise<LibraryWalk> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const scope = new ScanScope(MEDIA_DIR, options?.policy ?? folderPolicy(MEDIA_DIR), options?.translate);
  const walked = await walkMedia(MEDIA_DIR, signal);
  const index = new LibraryIndex(walked.files);
  const taskOutputs = findTaskOutputs(index.srtFiles, scope.outputDetectTasks);
  const sources = index.srtFiles
    .filter((srtPath) => scope.plans(srtPath) && !taskOutputs.has(caseKey(srtPath)))
    .sort(byNameLength);
  const request = options?.intake && {
    mode: options.intake,
    transcriptionAvailable: options.transcriptionAvailable === true && walked.errors.length === 0,
    signal,
  };
  const tracks: TrackPlans = request ? await planTracks(scope, index, request) : { plans: new Map(), unchecked: 0 };
  const intake = request
    ? await decideIntake(scope, index, taskOutputs, request, tracks.plans)
    : new Map<string, SubtitleIntakeDecision>();
  addIntakeSources(intake, sources, index);
  const sourcePlans = planSources(scope, index, sources, intake, tracks.plans);
  // Only source subtitles without a video need their own modification time.
  const orphanMtimes = await statMtimes(
    sources.filter((file) => !sourcePlans.get(file)?.videoPath),
    signal,
  );
  // One stat per video, a few at a time, instead of a blocking stat each.
  const videoMtimes = await statMtimes(index.videoFiles, signal);
  const jobRows = await unwalkedJobRows(scope.mediaRoot, walked, index, signal);
  signal?.throwIfAborted();
  const library = {
    scope,
    walked,
    index,
    intake,
    tracks,
    sources: sourcePlans,
    videoMtimes,
    orphanMtimes,
    ...jobRows,
    signal,
  };
  return { draft: () => planScan(library, false), commit: (held) => planScan(library, true, held) };
}
