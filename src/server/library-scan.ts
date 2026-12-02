import { getAllSettings, getSetting } from "./config.js";
import { logger } from "./logger.js";
import { runQueueSafely } from "./queue.js";
import { getTranscriptionBackendUrl } from "./routes/transcription.js";
import path from "node:path";
import { decidedTopFolders, folderPolicy, folderSettingsRevision, markTopFoldersSeen } from "./folder-settings.js";
import { MEDIA_DIR, scanFolder, topFolder, walkLibrary, type ScanResult } from "./scanner.js";
import { earlierWork, planHolds, recordHolds, scanWork } from "./scan-hold.js";
import { readSettings } from "./settings-schema.js";
import { broadcast } from "./sse.js";
import {
  enqueueTranscripts,
  intakeTranscripts,
  missingTranscripts,
  unclaimedTranscripts,
} from "./transcription/scheduled.js";

export type ScanTrigger = "full" | "past-hold" | "watcher" | "poll" | "settings";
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
  // An event may refer to a file behind the current walk. Let the first
  // waiter start a follow-up and share it with events waiting on that walk.
  let needsFollowUp = trigger === "watcher";
  while (inFlight) {
    const current = inFlight;
    // A manual scan must survive pausing either automatic source.
    const manual = trigger === "full" || trigger === "past-hold";
    const share = manual ? current.trigger === trigger && current.release === releaseKey : !needsFollowUp;
    try {
      const result = await current.result;
      if (share) return result;
    } catch (error) {
      if (share && !current.signal?.aborted) throw error;
    }
    signal?.throwIfAborted();
    needsFollowUp = false;
  }
  const result = runScan(trigger, trigger === "past-hold" ? release : [], signal);
  inFlight = { trigger, release: releaseKey, signal, result };
  try {
    return await result;
  } finally {
    inFlight = null;
  }
}

async function planWithSettledFolderSettings(signal?: AbortSignal) {
  for (;;) {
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
          ])
        : [];
    if (revision === folderSettingsRevision()) return { walk, draft, automatic, transcripts, policy };
  }
}

async function runScan(trigger: ScanTrigger, release: ScanRelease, signal?: AbortSignal): Promise<ScanResult> {
  const { walk, draft, automatic, transcripts, policy } = await planWithSettledFolderSettings(signal);
  const { auto_translate: autoTranslate, scan_hold_limit: limit } = readSettings();
  const earlier = earlierWork(autoTranslate, (file) => !policy.leftAlone(file));
  const planned = planHolds(scanWork(automatic, transcripts, autoTranslate), {
    limit,
    release: release === "all" ? "all" : new Set(release),
    decided: new Set([...decidedTopFolders(), ...earlier.foldersWithHistory]),
    queuedByFolder: earlier.queuedByFolder,
  });
  const held = new Set(planned.map((hold) => hold.folder));
  const result = walk.commit(held);
  if (result.newJobs > 0 && autoTranslate) setTimeout(() => runQueueSafely(), 100);
  enqueueTranscripts(transcripts.filter(({ input }) => !held.has(topFolder(input))));
  recordHolds(planned, limit, { reopenHidden: trigger === "full" });
  if (result.complete) {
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
    total: result.totalSubtitles,
    complete: result.complete,
    errors: result.errors,
  });
  if (trigger === "watcher") {
    for (const error of result.errors) {
      logger.warn("scan", `Watcher scan could not read ${error.path}: ${error.message}`);
    }
    if (result.newJobs > 0) logger.info("scan", `Watcher: ${result.newJobs} new jobs queued`);
  }
  return result;
}

export function previewLibraryScan(): Promise<ScanResult> {
  const transcriptionAvailable =
    getSetting("transcription_enabled") === "1" && Boolean(getTranscriptionBackendUrl(getAllSettings()));
  return scanFolder(false, { intake: "preview", transcriptionAvailable });
}
