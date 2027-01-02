import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { EmbeddedSubtitleTrack } from "../../shared/embedded-subtitles.js";
import { CONTAINER_INPUT, EmbeddedSubtitleError, ffmpegBinary, missingTool, runTool } from "../embedded-subtitles.js";
import { readSubtitleText } from "../subtitle-text.js";
import { createSlots } from "./slots.js";

/** Where FFmpeg writes before a subtitle is checked. In the data folder, so a crash never leaves it in the media. */
const WORK_DIR = path.resolve(process.env.DATA_DIR || "./data", "embedded-extraction");
const MUXERS = { srt: "srt", ass: "ass", ssa: "ass", vtt: "webvtt" };

/** Whole videos read at once. Each keeps a disk or a network share busy from start to end. */
export const EXTRACTIONS_AT_ONCE = 2;
const extractionSlots = createSlots(EXTRACTIONS_AT_ONCE);

/** How much of a video is read to tell a language or show a preview. */
export const SAMPLE_MINUTES = 20;

// A track's lines are spread over the whole file, so FFmpeg reads all of it: the time allowed follows the size.
const MIN_TIMEOUT_MS = 120_000;
const SLOWEST_BYTES_PER_MS = 5_000;

export interface ReadTrack {
  track: EmbeddedSubtitleTrack;
  format: NonNullable<EmbeddedSubtitleTrack["format"]>;
  /** Null when the track is not UTF-8 text or is unreasonably large. */
  content: string | null;
}

/**
 * The text of several tracks, read from the video in one pass. The video is
 * only ever read: no stream is decoded except an old text format SRT has no
 * copy of.
 */
export async function readTracks(
  file: string,
  tracks: readonly EmbeddedSubtitleTrack[],
  { signal, minutes }: { signal?: AbortSignal; minutes?: number } = {},
): Promise<ReadTrack[]> {
  const read = () => readTrackText(file, tracks, { signal, minutes });
  return minutes ? read() : extractionSlots.run(read);
}

async function readTrackText(
  file: string,
  tracks: readonly EmbeddedSubtitleTrack[],
  { signal, minutes }: { signal?: AbortSignal; minutes?: number },
): Promise<ReadTrack[]> {
  signal?.throwIfAborted();
  const wanted = tracks.flatMap((track) => (track.format ? [{ track, format: track.format }] : []));
  if (wanted.length === 0) return [];
  const size = (await stat(file)).size;
  const dir = path.join(WORK_DIR, randomUUID());
  await mkdir(dir, { recursive: true });
  const outputOf = (track: EmbeddedSubtitleTrack) => path.join(dir, `${track.index}.sub`);
  try {
    await runTool(
      ffmpegBinary(),
      [
        "-nostdin",
        "-v",
        "error",
        ...CONTAINER_INPUT,
        ...(minutes ? ["-t", String(minutes * 60)] : []),
        "-i",
        file,
        ...wanted.flatMap(({ track, format }) => [
          "-map",
          `0:${track.index}`,
          "-c:s",
          track.codec === "mov_text" || track.codec === "text" ? "subrip" : "copy",
          "-f",
          MUXERS[format],
          outputOf(track),
        ]),
      ],
      {
        timeout: Math.max(MIN_TIMEOUT_MS, Math.ceil(size / SLOWEST_BYTES_PER_MS)),
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
        signal,
      },
    );
    return await Promise.all(
      wanted.map(async ({ track, format }) => ({
        track,
        format,
        content: await readSubtitleText(outputOf(track)).catch(() => null),
      })),
    );
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof EmbeddedSubtitleError) throw error;
    throw (
      missingTool(error, "FFmpeg") ??
      new EmbeddedSubtitleError(
        422,
        (error as { killed?: boolean }).killed
          ? "Reading the video took too long. Check the connection to the media folder."
          : "The selected subtitle track could not be extracted. The video may be damaged or unreachable.",
      )
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Removes what an extraction stopped by a crash left in the data folder. */
export async function clearExtractionWork(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true }).catch(() => {});
}
