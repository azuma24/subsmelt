import fs from "node:fs";
import path from "node:path";
import type { JobRow } from "../db.js";
import { checkDestination, extractTrack, probeVideo } from "../embedded-subtitles.js";
import { logger } from "../logger.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";

// Batches into different languages can read the same track at once; the
// first extraction publishes the subtitle and the others wait for it.
const extracting = new Map<string, Promise<void>>();

export async function extractJobSource(job: JobRow, signal: AbortSignal): Promise<void> {
  if (job.source_track === null || job.source_track === undefined || !job.video_path) return;
  const running = extracting.get(job.srt_path);
  if (running) await running.catch(() => {});
  if (fs.existsSync(job.srt_path)) return;
  const extraction = extract(job, job.video_path, job.source_track, signal);
  extracting.set(job.srt_path, extraction);
  try {
    await extraction;
  } finally {
    if (extracting.get(job.srt_path) === extraction) extracting.delete(job.srt_path);
  }
}

async function extract(job: JobRow, videoPath: string, sourceTrack: number, signal: AbortSignal): Promise<void> {
  assertMediaPathAllowed(videoPath, MEDIA_DIR);
  assertMediaPathAllowed(job.srt_path, MEDIA_DIR);
  const probe = await probeVideo(videoPath, { signal, requireClean: true });
  const track = probe.tracks.find((candidate) => candidate.index === sourceTrack);
  if (!track?.format || checkDestination(videoPath, track, track.format) !== job.srt_path) {
    throw new Error("The video's subtitle tracks changed after the folder translation was queued");
  }
  await extractTrack(videoPath, probe.revision, track, { signal, validateTiming: true });
  logger.info("queue", `Extracted ${path.basename(job.srt_path)} from the video to translate it`, job.id);
}
