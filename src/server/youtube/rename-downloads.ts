import fs from "node:fs";
import path from "node:path";
import db from "../db.js";
import { moveCleanupRecords } from "../cleanup-records.js";
import { correctionOriginalPath, mediaRelativePath } from "../corrections.js";
import { errorMessage } from "../errors.js";
import { folderMoveOfPlaylist } from "../folder-move-lock.js";
import { logger } from "../logger.js";
import { caseKey } from "../media-paths.js";
import { MEDIA_DIR } from "../scanner.js";
import { transcriptionHistory, videoMarkLists } from "../transcription-history.js";
import { renameTitleBase } from "../translator/title-sidecar.js";
import { belongsToStem, cleanTitle, freeStem, hasLegacyId, stemOf, videoStemIn } from "./file-names.js";
import type { YoutubeStore } from "./store.js";

/**
 * Downloads made before 1.0.5 are named "<title> [<id>].<ext>". At start,
 * before any worker runs, each is renamed to its clean title with every file
 * beside it under the same name (subtitles, translations, info JSON, kept
 * correction originals), and every record that names those files follows.
 * Safe to run again: a rename stopped part-way is finished, a done one is
 * not touched, and a playlist whose folder move has not finished waits.
 */

interface Legacy {
  video_id: string;
  playlist_id: string;
  title: string | null;
  media_path: string;
}

/** Where a file of the old name belongs under the new one; null for any other file. */
type Renamed = (file: string) => string | null;

const INFO_SUFFIX = ".info.json";

const inMedia = (stored: string) => (path.isAbsolute(stored) ? stored : path.join(MEDIA_DIR, stored));

function renamer(dir: string, from: string, to: string): Renamed {
  return (file) => {
    const name = path.basename(file);
    if (path.dirname(path.resolve(file)) !== path.resolve(dir) || !belongsToStem(name, from)) return null;
    return path.join(path.dirname(file), `${to}${name.slice(from.length)}`);
  };
}

function readTitle(file: string): string | null {
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return typeof info.title === "string" && info.title.trim() ? info.title : null;
  } catch {
    return null;
  }
}

/** The clean name the video's files take: one a stopped rename already gave them, else a free one from its title. */
function newStemFor(row: Legacy, dir: string, names: string[], oldStem: string): string {
  const claimed = videoStemIn(dir, names, row.video_id);
  if (claimed !== null && !hasLegacyId(`${claimed}.`, row.video_id)) return claimed;
  const title =
    readTitle(path.join(dir, `${oldStem}${INFO_SUFFIX}`)) ??
    row.title ??
    oldStem.slice(0, -`[${row.video_id}]`.length).trim();
  return freeStem(names, cleanTitle(title, row.video_id), oldStem);
}

/** The info JSON first, so a stop part-way leaves the new name claimed; the media file last. */
function renameOrder(group: string[], mediaName: string): string[] {
  const info = group.filter((name) => name.endsWith(INFO_SUFFIX));
  const rest = group.filter((name) => !name.endsWith(INFO_SUFFIX) && name !== mediaName);
  return [...info, ...rest, ...(group.includes(mediaName) ? [mediaName] : [])];
}

/** Renames the files on disk, each with its kept correction original. False when a new name is already taken. */
function renameFiles(dir: string, group: string[], mediaName: string, moved: Renamed): boolean {
  const targets = group.map((name) => moved(path.join(dir, name))!);
  const taken = targets.find((target) => fs.existsSync(target));
  if (taken) {
    logger.warn("youtube", `Could not rename the files of ${mediaName}: ${path.basename(taken)} already exists`);
    return false;
  }
  for (const name of renameOrder(group, mediaName)) {
    const from = path.join(dir, name);
    const original = correctionOriginalPath(from);
    if (fs.existsSync(original)) fs.renameSync(original, correctionOriginalPath(moved(from)!));
    fs.renameSync(from, moved(from)!);
  }
  return true;
}

function rewriteVideo(store: YoutubeStore, videoId: string, moved: Renamed, now: string): void {
  const row = store.db
    .prepare("SELECT media_path, subtitle_path FROM youtube_videos WHERE video_id = ?")
    .get(videoId) as { media_path: string | null; subtitle_path: string | null };
  const follow = (stored: string | null) => {
    const target = stored === null ? null : moved(inMedia(stored));
    if (target === null || stored === null) return stored;
    return path.isAbsolute(stored) ? target : path.relative(MEDIA_DIR, target).split(path.sep).join("/");
  };
  store.db
    .prepare("UPDATE youtube_videos SET media_path = ?, subtitle_path = ?, updated_at = ? WHERE video_id = ?")
    .run(follow(row.media_path), follow(row.subtitle_path), now, videoId);
}

function rewriteJobs(prefix: string, moved: Renamed): void {
  const starts = "substr(?, 1, length(@prefix)) = @prefix";
  const rows = db
    .prepare(
      `SELECT id, srt_path, output_path, video_path, output_claim FROM jobs
       WHERE ${["srt_path", "output_path", "video_path"].map((c) => starts.replace("?", c)).join(" OR ")}`,
    )
    .all({ prefix }) as {
    id: number;
    srt_path: string;
    output_path: string;
    video_path: string | null;
    output_claim: string | null;
  }[];
  const update = db.prepare(
    "UPDATE jobs SET srt_path = ?, output_path = ?, video_path = ?, output_claim = ? WHERE id = ?",
  );
  const follow = (file: string) => moved(file) ?? file;
  for (const job of rows) {
    const output = follow(job.output_path);
    const claim = job.output_claim === null ? null : caseKey(output);
    update.run(follow(job.srt_path), output, job.video_path && follow(job.video_path), claim, job.id);
  }
  const usage = db
    .prepare(`SELECT DISTINCT src FROM llm_usage WHERE ${starts.replace("?", "src")}`)
    .pluck()
    .all({ prefix }) as string[];
  for (const src of usage) db.prepare("UPDATE llm_usage SET src = ? WHERE src = ?").run(follow(src), src);
}

/** A "new files only" folder lists the files it found; a renamed one is the same file, not a new one. */
function rewriteBaseline(dir: string, from: string, to: string): void {
  const rel = mediaRelativePath(dir);
  if (rel === null) return;
  const keyOf = (stem: string) => caseKey(rel === "" ? `${stem}.` : `${rel}/${stem}.`);
  const [oldKey, newKey] = [keyOf(from), keyOf(to)];
  db.prepare(
    "UPDATE OR IGNORE folder_baseline SET path_key = ? || substr(path_key, length(?) + 1) WHERE substr(path_key, 1, length(?)) = ?",
  ).run(newKey, oldKey, oldKey, oldKey);
}

// A rename is written down before its first file moves and struck once every record follows, so a
// start after a stop finishes it under the same name, whatever the disk shows by then.
db.exec(`
  CREATE TABLE IF NOT EXISTS youtube_download_renames (
    video_id TEXT PRIMARY KEY,
    dir TEXT NOT NULL,
    old_stem TEXT NOT NULL,
    new_stem TEXT NOT NULL,
    media_name TEXT NOT NULL
  )
`);

interface Planned {
  video_id: string;
  dir: string;
  old_stem: string;
  new_stem: string;
  media_name: string;
}

const plannedRenames = () => db.prepare("SELECT * FROM youtube_download_renames").all() as Planned[];
const strike = (videoId: string) => db.prepare("DELETE FROM youtube_download_renames WHERE video_id = ?").run(videoId);

/** The names other renames already took in the folder, as files they will be: no two may take one. */
const plannedNamesIn = (dir: string) =>
  plannedRenames()
    .filter((planned) => planned.dir === dir)
    .map((planned) => `${planned.new_stem}${INFO_SUFFIX}`);

/** Writes down the rename of a video's files; null when there is nothing to rename. */
function plan(row: Legacy): Planned | null {
  const media = inMedia(row.media_path);
  const dir = path.dirname(media);
  // A folder that is gone has nothing to rename; its row is the scan's and the worker's to settle.
  if (!fs.existsSync(dir)) return null;
  const oldStem = stemOf(media);
  const planned: Planned = {
    video_id: row.video_id,
    dir,
    old_stem: oldStem,
    new_stem: newStemFor(row, dir, [...fs.readdirSync(dir), ...plannedNamesIn(dir)], oldStem),
    media_name: path.basename(media),
  };
  db.prepare(
    "INSERT INTO youtube_download_renames (video_id, dir, old_stem, new_stem, media_name) VALUES (@video_id, @dir, @old_stem, @new_stem, @media_name)",
  ).run(planned);
  return planned;
}

/** Renames one video's files and rewrites the records that name them. False when a new name is taken. */
function carryOut(store: YoutubeStore, planned: Planned, now: string): boolean {
  const { video_id: videoId, dir, old_stem: oldStem, new_stem: newStem } = planned;
  const moved = renamer(dir, oldStem, newStem);
  const group = fs.readdirSync(dir).filter((name) => belongsToStem(name, oldStem));
  if (!renameFiles(dir, group, planned.media_name, moved)) return false;
  renameTitleBase(dir, oldStem, newStem);
  db.transaction(() => {
    rewriteVideo(store, videoId, moved, now);
    rewriteJobs(path.join(dir, `${oldStem}.`), moved);
    rewriteBaseline(dir, oldStem, newStem);
    moveCleanupRecords(moved);
  })();
  return true;
}

function legacyRows(store: YoutubeStore): Legacy[] {
  return (
    store.db
      .prepare(
        "SELECT video_id, playlist_id, title, media_path FROM youtube_videos WHERE media_path IS NOT NULL AND instr(media_path, '[') > 0",
      )
      .all() as Legacy[]
  ).filter((row) => hasLegacyId(path.basename(row.media_path), row.video_id));
}

/** The renames to carry out: those a stopped start wrote down, then every download still named with its id. */
function renamesDue(store: YoutubeStore, waits: (row: Legacy) => boolean): Planned[] {
  const due = plannedRenames();
  const planned = new Set(due.map((rename) => rename.video_id));
  for (const row of legacyRows(store)) {
    if (planned.has(row.video_id) || waits(row)) continue;
    const next = plan(row);
    if (next) due.push(next);
  }
  return due;
}

export interface RenameOptions {
  /** Media files that transcription work still waits on or runs on: their names stay until it is done. */
  transcribeInputs?: () => readonly string[];
  now?: Date;
}

/**
 * Renames every download still named with its id. A playlist whose folder
 * move is not finished, and a video whose transcription is queued or running,
 * wait for a later start. Returns how many videos were renamed.
 */
export async function renameLegacyDownloads(store: YoutubeStore, options: RenameOptions = {}): Promise<number> {
  const busy = new Set((options.transcribeInputs?.() ?? []).map((file) => path.resolve(file)));
  const waits = (row: Legacy) =>
    folderMoveOfPlaylist(row.playlist_id) !== null || busy.has(path.resolve(inMedia(row.media_path)));
  const now = (options.now ?? new Date()).toISOString();
  const done: Planned[] = [];
  for (const planned of renamesDue(store, waits)) {
    try {
      if (carryOut(store, planned, now)) done.push(planned);
      else strike(planned.video_id);
    } catch (error) {
      logger.warn("youtube", `Could not rename the files of ${planned.media_name}: ${errorMessage(error)}`);
    }
  }
  if (done.length === 0) return 0;
  const renamers = done.map((planned) => renamer(planned.dir, planned.old_stem, planned.new_stem));
  const moved: Renamed = (file) => renamers.reduce<string | null>((found, next) => found ?? next(file), null);
  try {
    await transcriptionHistory.movePaths(moved);
    for (const marks of videoMarkLists) marks.movePaths(moved);
  } catch (error) {
    // The renames stay written down, so the next start carries the history along.
    logger.warn("youtube", `Renamed downloads, but the transcription history could not follow: ${errorMessage(error)}`);
    return done.length;
  }
  for (const planned of done) strike(planned.video_id);
  logger.info("youtube", `Renamed ${done.length} downloads to their titles alone`);
  return done.length;
}
