import path from "node:path";
import db from "../../db.js";
import { moveFolderSettings } from "../../folder-settings.js";
import { caseKey } from "../../media-paths.js";
import { MEDIA_DIR } from "../../scanner.js";
import { findPlaylist, savePlaylist } from "../playlists.js";
import type { YoutubeStore } from "../store.js";
import { markCommitted } from "./intent.js";
import { likePrefix, movedPath, type StoredMove } from "./plan.js";
import type { Roots } from "./steps.js";

const mediaPrefix = (move: StoredMove) => path.join(MEDIA_DIR, ...move.media.from.split("/"));

function movedStored(move: StoredMove, roots: Roots, stored: string | null): string | null {
  if (!stored) return null;
  const moved = movedPath(move, roots, "media", path.isAbsolute(stored) ? stored : path.join(MEDIA_DIR, stored));
  if (!moved) return null;
  return path.isAbsolute(stored) ? moved : path.relative(MEDIA_DIR, moved).split(path.sep).join("/");
}

function rewriteVideos(store: YoutubeStore, move: StoredMove, roots: Roots, now: string): void {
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
    const media = movedStored(move, roots, row.media_path);
    const subtitle = movedStored(move, roots, row.subtitle_path);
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
    const moved = movedPath(move, roots, "notes", row.note_path);
    if (moved) store.setNotePath(row.video_id, moved, now, roots.notes);
  }
}

function rewriteJobs(move: StoredMove, roots: Roots): void {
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
  const moved = (file: string) => movedPath(move, roots, "media", file) ?? file;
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

function rewriteLibraryFolder(move: StoredMove): void {
  if (move.split.media) return;
  const { from, to } = move.media;
  moveFolderSettings(from, to);
  db.prepare(
    "UPDATE translation_batches SET folder = ? || substr(folder, length(?) + 1) WHERE folder = ? OR substr(folder, 1, length(?) + 1) = ? || '/'",
  ).run(to, from, from, from, from);
}

export function rewriteRecords(store: YoutubeStore, move: StoredMove, roots: Roots, now: string): void {
  db.transaction(() => {
    rewriteVideos(store, move, roots, now);
    rewriteJobs(move, roots);
    rewriteLibraryFolder(move);
    const playlist = findPlaylist(move.playlistId);
    if (playlist) savePlaylist({ ...playlist, folder: move.folder.to });
    markCommitted();
  })();
}
