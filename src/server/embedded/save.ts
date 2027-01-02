import fs from "node:fs";
import path from "node:path";
import type { EmbeddedSubtitleTrack, ExtractedTrack } from "../../shared/embedded-subtitles.js";
import db, { getJobOutputOwner } from "../db.js";
import { EmbeddedSubtitleError, publishSubtitleSidecar, sidecarPath } from "../embedded-subtitles.js";
import { assertNotHeld } from "../folder-move-lock.js";
import { logger } from "../logger.js";
import { findAnyCase } from "../output-names.js";
import { hasValidSubtitleText } from "../subtitle-text.js";
import { convertSubtitle, cuesOf, parseSubtitle } from "../translator/convert.js";
import { visibleCueText } from "../translator/cues.js";
import { strictCueTime } from "../translator/srt-vtt.js";
import { readTracks } from "./extract.js";

const recordSource = db.prepare(
  `INSERT OR REPLACE INTO extracted_subtitles (path, video_path, track_index, codec, language, title, stamp)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
);
/** Size and change time of the content: renaming a video or changing its rights leaves its tracks as they were. */
const contentStamp = (revision: string): string => revision.split(":").slice(2, 4).join(":");

/** The files written from this version of a video's tracks that are still there, by stream index. */
export function savedTracks(video: string, revision: string): Map<number, string> {
  const rows = db
    .prepare("SELECT path, track_index FROM extracted_subtitles WHERE video_path = ? AND stamp = ? ORDER BY path DESC")
    .all(video, contentStamp(revision)) as { path: string; track_index: number }[];
  return new Map(
    rows.filter((row) => fs.existsSync(row.path)).map((row) => [row.track_index, path.basename(row.path)]),
  );
}

/** Every file SubSmelt wrote from a track, for the scan to label. A file since deleted may still be named. */
export function extractedPaths(): Set<string> {
  return new Set(db.prepare("SELECT path FROM extracted_subtitles").pluck().all() as string[]);
}

/**
 * A track a person asked for may hold odd lines, such as ASS typesetting that
 * lasts no time at all. It needs text, and clocks that read for most of its lines.
 */
function readsAsSubtitle(content: string, format: string): boolean {
  const cues = cuesOf(parseSubtitle(content, format));
  const timed = cues.filter(({ data }) => {
    const start = strictCueTime(data?.start);
    const end = strictCueTime(data?.end);
    return start !== null && end !== null && end >= start;
  });
  return (
    timed.length * 2 > cues.length && timed.some(({ data }) => visibleCueText(data?.text ?? "", format).trim() !== "")
  );
}

/** The formats a track is saved in: its own, and SRT beside it when the setting asks for a copy. */
export function sidecarFormats({ format }: EmbeddedSubtitleTrack, srtCopy: boolean): string[] {
  if (!format) return [];
  return srtCopy && format !== "srt" ? [format, "srt"] : [format];
}

interface SaveOptions {
  signal?: AbortSignal;
  /** Refuse a track with a line the translator's own reading of a source would refuse. */
  strict?: boolean;
  /** Also write an SRT copy beside a track in another format. */
  srtCopy?: boolean;
}

/**
 * Writes tracks beside their video, reading the video once for all of them. A
 * name already taken is left alone. Throws when nothing can be read or
 * written at all; one bad track is reported and the others are still saved.
 */
export async function saveTracks(
  video: string,
  revision: string,
  tracks: readonly EmbeddedSubtitleTrack[],
  { signal, strict = false, srtCopy = false }: SaveOptions = {},
): Promise<ExtractedTrack[]> {
  assertNotHeld(video);
  const claimed = new Set<string>();
  const plans = tracks.map((track) => {
    if (!track.format)
      throw new EmbeddedSubtitleError(
        422,
        track.isBitmap
          ? "Image-based subtitle — OCR required, extraction skipped."
          : "This subtitle format is not supported for import.",
      );
    const files = sidecarFormats(track, srtCopy).map((format) => {
      const destination = sidecarPath(video, track, format);
      const taken = claimed.has(destination) || findAnyCase(destination) !== null;
      claimed.add(destination);
      return { format, destination, taken };
    });
    return { track, files };
  });
  const open = plans.filter(({ files }) => files.some((file) => !file.taken)).map(({ track }) => track);
  const contents = new Map(
    (await readTracks(video, open, { signal })).map(({ track, content }) => [track.index, content]),
  );

  const results: ExtractedTrack[] = [];
  for (const { track, files } of plans) {
    const content = contents.get(track.index) ?? null;
    for (const { format, destination, taken } of files) {
      const entry = { track: track.index, file: path.basename(destination) };
      const problem = taken ? null : trackProblem(content, track.format ?? "", destination, strict);
      if (taken || content === null || problem) {
        results.push(taken ? { ...entry, result: "exists" } : { ...entry, result: "failed", error: problem ?? "" });
        continue;
      }
      const text = format === track.format ? content : convertSubtitle(content, `.${track.format}`, `.${format}`);
      try {
        await publishSubtitleSidecar(video, revision, destination, text, signal);
      } catch (error) {
        if (!(error instanceof EmbeddedSubtitleError) || error.status !== 409) throw error;
        results.push({ ...entry, result: "exists" });
        continue;
      }
      recordSource.run(
        destination,
        video,
        track.index,
        track.codec,
        track.language,
        track.title,
        contentStamp(revision),
      );
      results.push({ ...entry, result: "saved" });
      logger.info(
        "scan",
        `Extracted ${entry.file} from ${path.basename(video)} (stream ${track.index}, ${track.language ?? "no language tag"}, ${track.codec}, ${track.kind})`,
      );
    }
  }
  return results;
}

/** Why a track's text cannot be written, or null. */
function trackProblem(content: string | null, format: string, destination: string, strict: boolean): string | null {
  if (content === null) return "The subtitle track is not UTF-8 text, or is larger than 16 MB.";
  const valid = strict ? hasValidSubtitleText(content, format) : readsAsSubtitle(content, format);
  if (!valid) return "The selected subtitle track has no text cues, or its timestamps cannot be read.";
  if (getJobOutputOwner(destination)?.status === "translating")
    return `A translation is writing ${path.basename(destination)} now. Try again when it has finished.`;
  return null;
}
