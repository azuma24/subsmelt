import path from "node:path";
import type { EmbeddedSubtitleProbe, EmbeddedSubtitleTrack } from "../../shared/embedded-subtitles.js";
import db from "../db.js";
import { EmbeddedSubtitleError, embeddedVideoIdentity, probeVideo } from "../embedded-subtitles.js";
import { errorMessage } from "../errors.js";
import { logger } from "../logger.js";
import { visibleCueText } from "../translator/cues.js";
import { cuesOf, parseSubtitle } from "../translator/convert.js";
import { createSlots, orAbort } from "./slots.js";
import { readTracks, SAMPLE_MINUTES } from "./extract.js";
import { holdsDialogue, languageOfText, needsText } from "./identify.js";

/** Counted into the cache's stamp: raise it when a track is classified differently, so every video is read again. */
const CLASSIFIER_VERSION = 1;
const PROBES_AT_ONCE = 3;
/** A video FFprobe could not read is tried again after this long: a share that hiccuped looks like a damaged file. */
const RETRY_UNREADABLE = "-1 day";

db.exec(`DELETE FROM embedded_probes WHERE tracks IS NULL AND checked_at < datetime('now', '${RETRY_UNREADABLE}')`);

interface CacheRow {
  tracks: string | null;
  clean: number;
  sampled: number;
}

const select = db.prepare(
  `SELECT tracks, clean, sampled FROM embedded_probes
   WHERE path = ? AND stamp = ? AND (tracks IS NOT NULL OR checked_at >= datetime('now', '${RETRY_UNREADABLE}'))`,
);
const save = db.prepare(
  "INSERT OR REPLACE INTO embedded_probes (path, stamp, tracks, clean, sampled) VALUES (?, ?, ?, ?, ?)",
);

/** How often a video's tracks came from the cache, for the scan's log line. */
export const probeCounts = { cached: 0, read: 0 };

const probeSlots = createSlots(PROBES_AT_ONCE);
const pending = new Map<string, Promise<CachedTracks>>();

interface CachedTracks {
  tracks: EmbeddedSubtitleTrack[];
  clean: boolean;
  sampled: boolean;
}

const unreadable = () =>
  new EmbeddedSubtitleError(422, "The video’s subtitle tracks could not be read. The file may be damaged.");

interface ProbeOptions {
  signal?: AbortSignal;
  /** Read the video again even when nothing about the file changed. */
  fresh?: boolean;
  /** Read some of the text when the tag and the title leave a dialogue track's language open. */
  identify?: boolean;
  /** Refuse a list FFprobe complained about. */
  requireClean?: boolean;
}

/**
 * A video's subtitle tracks, read once per version of the file and kept in the
 * database. Requests for one video share a read, and only a few videos are
 * read at once so a network share keeps room for everything else.
 */
export async function probeTracks(file: string, options: ProbeOptions = {}): Promise<EmbeddedSubtitleProbe> {
  const { signal } = options;
  const { revision, stamp: fileStamp } = await embeddedVideoIdentity(file);
  signal?.throwIfAborted();
  const stamp = `${CLASSIFIER_VERSION}:${fileStamp}`;
  let found = options.fresh ? null : cached(file, stamp);
  if (found) probeCounts.cached++;
  else found = await shared(`${file}\0${stamp}\0list`, () => readList(file, revision, stamp), signal);
  if (options.identify && !found.sampled && found.tracks.some((track) => holdsDialogue(track) && needsText(track))) {
    const list = found;
    found = await shared(`${file}\0${stamp}\0text`, () => identifyByText(file, revision, stamp, list), signal);
  }
  if (options.requireClean && !found.clean) throw unreadable();
  return { revision, tracks: found.tracks };
}

function cached(file: string, stamp: string): CachedTracks | null {
  const row = select.get(file, stamp) as CacheRow | undefined;
  if (!row) return null;
  if (row.tracks === null) {
    probeCounts.cached++;
    throw unreadable();
  }
  return {
    tracks: JSON.parse(row.tracks) as EmbeddedSubtitleTrack[],
    clean: row.clean === 1,
    sampled: row.sampled === 1,
  };
}

/** Runs one read per key. A caller that gives up stops waiting; the read goes on for the others and the cache. */
async function shared(key: string, read: () => Promise<CachedTracks>, signal?: AbortSignal): Promise<CachedTracks> {
  let reading = pending.get(key);
  if (!reading) {
    reading = probeSlots.run(read).finally(() => pending.delete(key));
    pending.set(key, reading);
  }
  if (!signal) return reading;
  reading.catch(() => {});
  return orAbort(reading, signal);
}

/** What the cache holds for a video as it is now, or null when it would have to be read. Opens no video. */
export async function cachedTracks(file: string): Promise<EmbeddedSubtitleProbe | null> {
  const { revision, stamp } = await embeddedVideoIdentity(file);
  const found = cached(file, `${CLASSIFIER_VERSION}:${stamp}`);
  return found?.clean ? { revision, tracks: found.tracks } : null;
}

async function readList(file: string, revision: string, stamp: string): Promise<CachedTracks> {
  probeCounts.read++;
  try {
    const probe = await probeVideo(file);
    if (probe.revision !== revision) throw new EmbeddedSubtitleError(412, "The video changed.");
    save.run(file, stamp, JSON.stringify(probe.tracks), probe.clean ? 1 : 0, 0);
    return { tracks: probe.tracks, clean: probe.clean, sampled: false };
  } catch (error) {
    logger.warn("scan", `Could not read the subtitle tracks of ${path.basename(file)}: ${errorMessage(error)}`);
    if (error instanceof EmbeddedSubtitleError && error.status === 422) save.run(file, stamp, null, 0, 0);
    throw error;
  }
}

/** Settles open languages from the first minutes of text. A failed read leaves them open and is not repeated, unless FFmpeg is missing. */
async function identifyByText(
  file: string,
  revision: string,
  stamp: string,
  found: CachedTracks,
): Promise<CachedTracks> {
  const open = found.tracks.filter((track) => holdsDialogue(track) && needsText(track));
  const texts = new Map<number, string>();
  try {
    for (const { track, content, format } of await readTracks(file, open, { minutes: SAMPLE_MINUTES })) {
      if (content === null) continue;
      const lines = cuesOf(parseSubtitle(content, format)).map((cue) => visibleCueText(cue.data?.text ?? "", format));
      texts.set(track.index, lines.join("\n"));
    }
  } catch (error) {
    logger.warn("scan", `Could not read the text of ${file} to tell its languages: ${errorMessage(error)}`);
    if (error instanceof EmbeddedSubtitleError && error.status === 503) return found;
  }
  const tracks = found.tracks.map((track) =>
    texts.has(track.index)
      ? { ...track, resolvedLanguage: languageOfText(texts.get(track.index) ?? "", track.resolvedLanguage) }
      : track,
  );
  if ((await embeddedVideoIdentity(file)).revision === revision)
    save.run(file, stamp, JSON.stringify(tracks), found.clean ? 1 : 0, 1);
  return { ...found, tracks, sampled: true };
}

/** Forgets the videos a complete scan did not find, so the cache stays the size of the library. */
export function pruneProbes(videos: ReadonlySet<string>): void {
  const paths = db.prepare("SELECT path FROM embedded_probes").pluck().all() as string[];
  const remove = db.prepare("DELETE FROM embedded_probes WHERE path = ?");
  db.transaction(() => {
    for (const file of paths) if (!videos.has(file)) remove.run(file);
  })();
}
