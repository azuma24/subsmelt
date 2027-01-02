import path from "node:path";
import db from "../../db.js";
import { moveFolderSettings } from "../../folder-settings.js";
import { caseKey } from "../../media-paths.js";
import { MEDIA_DIR } from "../../scanner.js";
import { findPlaylist, savePlaylist } from "../playlists.js";
import type { YoutubeStore } from "../store.js";
import type { MovedProof, SettledProof } from "./classify.js";
import { markCommitted } from "./intent.js";
import type { Roots, Tree } from "./manifest.js";
import { likePrefix, movedPath, type StoredMove } from "./plan.js";

/** Where a stored path belongs now; null when the move does not own it or its file stayed behind. */
type Moved = (tree: Tree, file: string) => string | null;

const mediaPrefix = (move: StoredMove) => path.join(MEDIA_DIR, ...move.media.from.split("/"));

function movedStored(moved: Moved, stored: string | null): string | null {
  if (!stored) return null;
  const target = moved("media", path.isAbsolute(stored) ? stored : path.join(MEDIA_DIR, stored));
  if (!target) return null;
  return path.isAbsolute(stored) ? target : path.relative(MEDIA_DIR, target).split(path.sep).join("/");
}

function rewriteVideos(store: YoutubeStore, move: StoredMove, roots: Roots, moved: Moved, now: string): void {
  const videos = store.db;
  const rows = videos
    .prepare(
      `SELECT video_id, media_path, subtitle_path FROM youtube_videos
       WHERE media_path LIKE @rel ESCAPE '\\' OR subtitle_path LIKE @rel ESCAPE '\\'
          OR media_path LIKE @abs ESCAPE '\\' OR subtitle_path LIKE @abs ESCAPE '\\'`,
    )
    .all({ rel: likePrefix(`${move.media.from}/`), abs: likePrefix(mediaPrefix(move)) }) as {
    video_id: string;
    media_path: string | null;
    subtitle_path: string | null;
  }[];
  const update = videos.prepare(
    "UPDATE youtube_videos SET media_path = ?, subtitle_path = ?, updated_at = ? WHERE video_id = ?",
  );
  for (const row of rows) {
    const media = movedStored(moved, row.media_path);
    const subtitle = movedStored(moved, row.subtitle_path);
    if (media || subtitle) update.run(media ?? row.media_path, subtitle ?? row.subtitle_path, now, row.video_id);
  }
  if (!move.notes) return;
  const notes = videos
    .prepare("SELECT video_id, note_path FROM youtube_videos WHERE note_path LIKE ? ESCAPE '\\'")
    .all(likePrefix(path.join(roots.notes, ...move.notes.from.split("/")))) as {
    video_id: string;
    note_path: string;
  }[];
  for (const row of notes) {
    const target = moved("notes", row.note_path);
    if (target) store.setNotePath(row.video_id, target, now, roots.notes);
  }
}

function rewriteJobs(move: StoredMove, movedTo: Moved): void {
  const prefix = likePrefix(mediaPrefix(move));
  const rows = db
    .prepare(
      `SELECT id, srt_path, output_path, video_path, output_claim FROM jobs
       WHERE srt_path LIKE @prefix ESCAPE '\\' OR output_path LIKE @prefix ESCAPE '\\' OR video_path LIKE @prefix ESCAPE '\\'`,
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
  const moved = (file: string) => movedTo("media", file) ?? file;
  for (const job of rows) {
    const output = moved(job.output_path);
    const claim = job.output_claim === null ? null : caseKey(output);
    update.run(moved(job.srt_path), output, job.video_path && moved(job.video_path), claim, job.id);
  }
  const usage = db
    .prepare("SELECT DISTINCT src FROM llm_usage WHERE src LIKE ? ESCAPE '\\'")
    .pluck()
    .all(prefix) as string[];
  const updateUsage = db.prepare("UPDATE llm_usage SET src = ? WHERE src = ?");
  for (const src of usage) updateUsage.run(moved(src), src);
}

/** Where tracks taken out of a video were saved, and the videos still waiting for that. */
function rewriteExtractions(move: StoredMove, movedTo: Moved): void {
  const prefix = likePrefix(mediaPrefix(move));
  for (const [table, column] of [
    ["extracted_subtitles", "path"],
    ["extracted_subtitles", "video_path"],
    ["embedded_extractions", "video_path"],
  ]) {
    const files = db
      .prepare(`SELECT DISTINCT ${column} FROM ${table} WHERE ${column} LIKE ? ESCAPE '\\'`)
      .pluck()
      .all(prefix) as string[];
    const update = db.prepare(`UPDATE OR REPLACE ${table} SET ${column} = ? WHERE ${column} = ?`);
    for (const file of files) update.run(movedTo("media", file) ?? file, file);
  }
}

function rewriteLibraryFolder(move: StoredMove): void {
  if (move.split.media) return;
  const { from, to } = move.media;
  moveFolderSettings(from, to);
  db.prepare(
    "UPDATE translation_batches SET folder = ? || substr(folder, length(?) + 1) WHERE folder = ? OR substr(folder, 1, length(?) + 1) = ? || '/'",
  ).run(to, from, from, from, from);
}

export function rewriteRecords(
  store: YoutubeStore,
  move: StoredMove,
  roots: Roots,
  proof: MovedProof | SettledProof,
  leftAtOld: ReadonlySet<string>,
  now: string,
): void {
  const moved: Moved = (tree, file) => (leftAtOld.has(file) ? null : movedPath(move, roots, tree, file));
  db.transaction(() => {
    rewriteVideos(store, move, roots, moved, now);
    rewriteJobs(move, moved);
    rewriteExtractions(move, moved);
    rewriteLibraryFolder(move);
    const playlist = findPlaylist(move.playlistId);
    if (playlist) savePlaylist({ ...playlist, folder: move.folder.to });
    markCommitted(move.playlistId, proof);
  })();
}
