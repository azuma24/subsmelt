import { getAllSettings, getSetting } from "./config.js";
import { logger } from "./logger.js";
import { runQueueSafely } from "./queue.js";
import { getTranscriptionBackendUrl } from "./routes/transcription.js";
import { scanFolder, walkLibrary, type ScanResult } from "./scanner.js";
import { clearScanHold, holdScan, scanWork } from "./scan-hold.js";
import { readSettings } from "./settings-schema.js";
import { broadcast } from "./sse.js";
import {
  enqueueTranscripts,
  intakeTranscripts,
  missingTranscripts,
  unclaimedTranscripts,
} from "./transcription/scheduled.js";

type ScanTrigger = "full" | "past-hold" | "watcher" | "poll";
let inFlight: { trigger: ScanTrigger; signal?: AbortSignal; result: Promise<ScanResult> } | null = null;

export async function scanAndEnqueue(trigger: ScanTrigger = "full", signal?: AbortSignal): Promise<ScanResult> {
  signal?.throwIfAborted();
  // An event may refer to a file behind the current walk. Let the first
  // waiter start a follow-up and share it with events waiting on that walk.
  let needsFollowUp = trigger === "watcher";
  while (inFlight) {
    const current = inFlight;
    // A manual scan must survive pausing either automatic source.
    const manual = trigger === "full" || trigger === "past-hold";
    const share = manual ? current.trigger === trigger : !needsFollowUp;
    try {
      const result = await current.result;
      if (share) return result;
    } catch (error) {
      if (share && !current.signal?.aborted) throw error;
    }
    signal?.throwIfAborted();
    needsFollowUp = false;
  }
  const result = runScan(trigger, signal);
  inFlight = { trigger, signal, result };
  try {
    return await result;
  } finally {
    inFlight = null;
  }
}

async function runScan(trigger: ScanTrigger, signal?: AbortSignal): Promise<ScanResult> {
  const typed = readSettings();
  const transcriptionAvailable = typed.transcription_enabled && Boolean(getTranscriptionBackendUrl(getAllSettings()));
  const walk = await walkLibrary({ intake: "run", transcriptionAvailable, signal });
  const draft = walk.draft();
  const transcripts =
    draft.complete && transcriptionAvailable
      ? unclaimedTranscripts([
          ...(await missingTranscripts(draft, typed.transcription_missing_subtitle_behavior, { signal })),
          ...(await intakeTranscripts(draft, signal)),
        ])
      : [];
  const { auto_translate: autoTranslate, scan_hold_limit: limit } = readSettings();
  const work = scanWork(draft, transcripts, autoTranslate);
  let result: ScanResult;
  if (trigger !== "past-hold" && limit > 0 && work.length > limit) {
    holdScan(work, limit, { reopenDismissed: trigger === "full" });
    result = { ...draft, newJobs: 0 };
  } else {
    result = walk.commit();
    if (result.newJobs > 0 && autoTranslate) setTimeout(() => runQueueSafely(), 100);
    enqueueTranscripts(transcripts);
    clearScanHold();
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
