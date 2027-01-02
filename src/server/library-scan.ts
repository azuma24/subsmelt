import { getAllSettings, getSetting } from "./config.js";
import { startExtractions } from "./embedded/queue.js";
import { pruneProbes } from "./embedded/tracks.js";
import { runQueueSafely } from "./queue.js";
import { getTranscriptionBackendUrl } from "./transcription/runtime.js";
import path from "node:path";
import { decidedTopFolders, folderPolicy, folderSettingsRevision, markTopFoldersSeen } from "./folder-settings.js";
import { MEDIA_DIR, scanFolder, topFolder, walkLibrary, type ScanResult } from "./scanner.js";
import { earlierWork, planHolds, recordHolds, scanWork } from "./scan-hold.js";
import { folderMoveCount, folderMoveRunning, untilNoFolderMove } from "./folder-move-lock.js";
import { readSettings } from "./settings-schema.js";
import { broadcast } from "./sse.js";
import { unfinishedVideos } from "./transcription-history.js";
import {
  enqueueTranscripts,
  intakeTranscripts,
  missingTranscripts,
  unclaimedTranscripts,
} from "./transcription/scheduled.js";

export type ScanTrigger = "full" | "past-hold" | "poll" | "settings";
/** A scan that queues translations starts the queue. A property, so tests can keep the queue idle. */
export const scanStartsQueue = { enabled: true };
export type ScanRelease = "all" | (string | null)[];
let inFlight: { trigger: ScanTrigger; release: string; signal?: AbortSignal; result: Promise<ScanResult> } | null =
  null;

export async function scanAndEnqueue(
  trigger: ScanTrigger = "full",
  signal?: AbortSignal,
  release: ScanRelease = "all",
): Promise<ScanResult> {
  signal?.throwIfAborted();
  const releaseKey = trigger === "past-hold" ? JSON.stringify(release) : "";
  while (inFlight) {
    const current = inFlight;
    // A manual scan must survive pausing the automatic one.
    const manual = trigger === "full" || trigger === "past-hold";
    const share = manual ? current.trigger === trigger && current.release === releaseKey : true;
    try {
      const result = await current.result;
      if (share) return result;
    } catch (error) {
      if (share && !current.signal?.aborted) throw error;
    }
    signal?.throwIfAborted();
  }
  const result = runScan(trigger, trigger === "past-hold" ? release : [], signal);
  inFlight = { trigger, release: releaseKey, signal, result };
  try {
    return await result;
  } finally {
    inFlight = null;
  }
}

async function planWithSettledFolderSettings(trigger: ScanTrigger, signal?: AbortSignal) {
  for (;;) {
    // A folder move during the walk leaves it naming paths the files have left, so the plan is made again.
    if (folderMoveRunning()) await untilNoFolderMove();
    const moves = folderMoveCount();
    const revision = folderSettingsRevision();
    const typed = readSettings();
    const transcriptionAvailable = typed.transcription_enabled && Boolean(getTranscriptionBackendUrl(getAllSettings()));
    const policy = folderPolicy(MEDIA_DIR);
    const walk = await walkLibrary({ intake: "run", transcriptionAvailable, signal, policy });
    const draft = walk.draft();
    const automatic = draft.files.filter((file) => !file.leftAlone);
    const noSubtitleFor = (video: string) =>
      policy.at(path.relative(path.resolve(MEDIA_DIR), path.dirname(video)).split(path.sep).join("/")).noSubtitle.value;
    const transcripts =
      draft.complete && transcriptionAvailable
        ? unclaimedTranscripts([
            ...(await missingTranscripts(automatic, noSubtitleFor, { signal })),
            ...(await intakeTranscripts(automatic, signal)),
            // Only the Scan button tries a failed or cancelled run again; polls would repeat it without end.
          ]).filter(({ input }) => trigger === "full" || !unfinishedVideos.has(input))
        : [];
    if (revision === folderSettingsRevision() && moves === folderMoveCount() && !folderMoveRunning())
      return { walk, draft, automatic, transcripts, policy };
  }
}

async function runScan(trigger: ScanTrigger, release: ScanRelease, signal?: AbortSignal): Promise<ScanResult> {
  const { walk, draft, automatic, transcripts, policy } = await planWithSettledFolderSettings(trigger, signal);
  const { scan_hold_limit: limit } = readSettings();
  const earlier = earlierWork((file) => !policy.leftAlone(file));
  const planned = planHolds(scanWork(automatic, transcripts), {
    limit,
    release: release === "all" ? "all" : new Set(release),
    decided: new Set([...decidedTopFolders(), ...earlier.foldersWithHistory]),
    queuedByFolder: earlier.queuedByFolder,
  });
  const held = new Set(planned.map((hold) => hold.folder));
  const result = walk.commit(held);
  if (result.newJobs > 0 && scanStartsQueue.enabled) setTimeout(() => runQueueSafely(), 100);
  startExtractions();
  enqueueTranscripts(transcripts.filter(({ input }) => !held.has(topFolder(input))));
  recordHolds(planned, limit, { reopenHidden: trigger === "full" });
  if (result.complete) {
    pruneProbes(new Set(draft.files.flatMap((file) => file.videoPath ?? [])));
    const waitingAsNew = new Set(planned.filter((hold) => hold.reason === "new_folder").map((hold) => hold.folder));
    const walked = draft.files.flatMap((file) => [
      file.videoPath,
      ...file.subtitles.map((subtitle) => subtitle.srtPath),
    ]);
    markTopFoldersSeen(
      new Set(
        walked
          .map((file) => (file ? topFolder(file) : null))
          .filter((folder): folder is string => folder !== null && !waitingAsNew.has(folder)),
      ),
    );
  }
  broadcast("scan:complete", {
    newJobs: result.newJobs,
    removedJobs: result.removedJobs,
    total: result.totalSubtitles,
    complete: result.complete,
    errors: result.errors,
  });
  return result;
}

export function previewLibraryScan(): Promise<ScanResult> {
  const transcriptionAvailable =
    getSetting("transcription_enabled") === "1" && Boolean(getTranscriptionBackendUrl(getAllSettings()));
  return scanFolder(false, { intake: "preview", transcriptionAvailable });
}
