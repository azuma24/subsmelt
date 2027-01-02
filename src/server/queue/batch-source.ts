import fs from "node:fs";
import path from "node:path";
import type { JobRow } from "../db.js";
import { EmbeddedSubtitleError, sidecarPath } from "../embedded-subtitles.js";
import { saveTracks } from "../embedded/save.js";
import { orAbort } from "../embedded/slots.js";
import { probeTracks } from "../embedded/tracks.js";
import { logger } from "../logger.js";
import { MEDIA_DIR } from "../scanner.js";
import { readSettings } from "../settings-schema.js";
import { clearJobCancel, registerAbort, releaseAbort } from "./state.js";
import { assertMediaPathAllowed } from "../transcription-client.js";

// Jobs into different languages can read the same track at once, and a waiting
// job's track is read ahead: one extraction publishes the subtitle for all of them.
const extracting = new Map<string, Promise<void>>();

type TrackJob = Pick<JobRow, "id" | "srt_path" | "video_path" | "source_track">;

const waitsForTrack = (job: TrackJob): boolean =>
  typeof job.source_track === "number" && Boolean(job.video_path) && !fs.existsSync(job.srt_path);

/** Makes sure the subtitle a job translates exists, extracting it from the video when the job names a track. */
export async function extractJobSource(job: TrackJob, signal: AbortSignal): Promise<void> {
  const { source_track: track, video_path: video } = job;
  if (typeof track !== "number" || !video || !waitsForTrack(job)) return;
  let extraction = extracting.get(job.srt_path);
  if (!extraction) {
    extraction = extract(job, video, track).finally(() => extracting.delete(job.srt_path));
    extracting.set(job.srt_path, extraction);
  }
  await orAbort(extraction, signal);
}

/**
 * Reads a claimed job's track before the job takes a connection, which other
 * work can use meanwhile. Returns why it could not, for the job to report.
 */
export async function readJobSource(job: TrackJob): Promise<unknown> {
  // A cancel that a stop overtook was never settled, and must not end this run.
  clearJobCancel(job.id);
  if (!waitsForTrack(job)) return null;
  const abort = new AbortController();
  registerAbort(job.id, abort);
  try {
    await extractJobSource(job, abort.signal);
    return null;
  } catch (error) {
    return error;
  } finally {
    releaseAbort(job.id, abort);
  }
}

/** Extracts a waiting job's track while another job translates, so a connection never waits for a disk. */
export function prepareJobSource(job: TrackJob): void {
  // The job reports a failure itself when its turn comes and it tries again.
  extractJobSource(job, new AbortController().signal).catch(() => {});
}

async function extract(job: TrackJob, video: string, sourceTrack: number): Promise<void> {
  assertMediaPathAllowed(video, MEDIA_DIR);
  assertMediaPathAllowed(job.srt_path, MEDIA_DIR);
  const probe = await probeTracks(video, { identify: true, requireClean: true });
  const track = probe.tracks.find((candidate) => candidate.index === sourceTrack);
  if (!track?.format || sidecarPath(video, track, track.format) !== job.srt_path)
    throw new Error("The video's subtitle tracks changed after its translation was queued");
  const results = await saveTracks(video, probe.revision, [track], {
    strict: true,
    srtCopy: readSettings().embedded_srt_copy,
  });
  const failure = results.find((result) => result.result === "failed");
  if (failure) throw new EmbeddedSubtitleError(422, failure.error ?? "The subtitle track could not be extracted.");
  logger.info("queue", `Extracted ${path.basename(job.srt_path)} from the video to translate it`, job.id);
}
