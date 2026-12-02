import fs from "node:fs";
import path from "node:path";
import type { JobRow } from "../db.js";
import { checkDestination, extractTrack, probeVideo } from "../embedded-subtitles.js";
import { logger } from "../logger.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";

export async function extractJobSource(job: JobRow, signal: AbortSignal): Promise<void> {
  if (job.source_track === null || job.source_track === undefined || !job.video_path) return;
  if (fs.existsSync(job.srt_path)) return;
  assertMediaPathAllowed(job.video_path, MEDIA_DIR);
  assertMediaPathAllowed(job.srt_path, MEDIA_DIR);
  const probe = await probeVideo(job.video_path, { signal, requireClean: true });
  const track = probe.tracks.find((candidate) => candidate.index === job.source_track);
  if (!track?.format || checkDestination(job.video_path, track, track.format) !== job.srt_path) {
    throw new Error("The video's subtitle tracks changed after the folder translation was queued");
  }
  await extractTrack(job.video_path, probe.revision, track, { signal, validateTiming: true });
  logger.info("queue", `Extracted ${path.basename(job.srt_path)} from the video to translate it`, job.id);
}
