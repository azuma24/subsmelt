import { after, beforeEach } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The environment is set before the database module loads, so each test file gets its own folders.
export const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-folder-move-"));
process.env.CONFIG_DIR = path.join(tmp, "config");
process.env.DATA_DIR = path.join(tmp, "data");
process.env.MEDIA_DIR = path.join(tmp, "media");
export const MEDIA = path.join(tmp, "media");
export const NOTES = path.join(tmp, "notes");
export const ORIGINALS = path.join(tmp, "data", "corrections-originals");
export const T0 = "2026-12-08T10:00:00.000Z";

export const db = (await import("../../db.js")).default;
export const config = await import("../../config.js");
const { caseKey } = await import("../../media-paths.js");
const { createJob } = await import("../../db.js");
const { recordUsage } = await import("../../usage.js");
const { defaultPlaylistFields, readPlaylists, removePlaylist, savePlaylist } = await import("../playlists.js");
const { YoutubeStore } = await import("../store.js");
const { inFlightTranscriptions } = await import("../../transcription/in-flight.js");
export const intent = await import("./intent.js");

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

export const store = new YoutubeStore(db, { notesRoot: NOTES });
export const active = new Set<string>();
export const deps = { store, worker: { activeVideos: () => active } };
export const FRENCH = Number(
  config.createTask({
    source_lang: "Automatic",
    target_lang: "French",
    output_pattern: "{{name}}.fr.srt",
    lang_code: "fr",
  }).lastInsertRowid,
);
export const SERENITY = "PLserenity000001";
export const ANCHOR = "PLanchor00000001";

export interface Seeded {
  media: string;
  transcript: string;
  translation: string;
  note: string;
  jobId: number;
}

export function seedVideo(playlistId: string, folder: string, videoId: string): Seeded {
  const dir = path.join(MEDIA, "YouTube", folder);
  fs.mkdirSync(dir, { recursive: true });
  const stem = path.join(dir, `Talk ${videoId} [${videoId}]`);
  const files = { media: `${stem}.m4a`, transcript: `${stem}.en.srt`, translation: `${stem}.fr.srt` };
  for (const file of [...Object.values(files), `${stem}.info.json`]) fs.writeFileSync(file, videoId);
  const rel = (file: string) => path.relative(MEDIA, file).split(path.sep).join("/");
  db.prepare(
    `INSERT INTO youtube_videos (video_id, playlist_id, title, status, media_path, subtitle_path, created_at, updated_at)
     VALUES (?, ?, ?, 'done', ?, ?, ?, ?)`,
  ).run(videoId, playlistId, `Talk ${videoId}`, rel(files.media), rel(files.transcript), T0, T0);
  const job = createJob({
    task_id: FRENCH,
    srt_path: files.transcript,
    output_path: files.translation,
    video_path: files.media,
    status: "done",
  });
  const jobId = Number(job.lastInsertRowid);
  db.prepare("UPDATE jobs SET output_claim = ? WHERE id = ?").run(caseKey(files.translation), jobId);
  recordUsage({
    kind: "chunk",
    connection: { id: "c", label: "c", provider: "local", model: "m" },
    jobId,
    src: files.transcript,
    srtName: path.basename(files.transcript),
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  });
  const noteDir = path.join(NOTES, folder);
  fs.mkdirSync(noteDir, { recursive: true });
  const note = path.join(noteDir, `Talk ${videoId} (${videoId}).md`);
  fs.writeFileSync(note, `note ${videoId}`);
  store.setNotePath(videoId, note, T0, NOTES);
  return { ...files, note, jobId };
}

export function follow(id: string, folder: string, videoIds: string[]): Seeded[] {
  savePlaylist({ id, title: "Latest", youtubeTitle: "Latest", ...defaultPlaylistFields(folder) });
  return videoIds.map((videoId) => seedVideo(id, folder, videoId));
}

export const videoRow = (videoId: string) =>
  db.prepare("SELECT media_path, subtitle_path, note_path FROM youtube_videos WHERE video_id = ?").get(videoId) as {
    media_path: string;
    subtitle_path: string;
    note_path: string;
  };
export const jobRow = (id: number) =>
  db.prepare("SELECT srt_path, output_path, video_path, output_claim FROM jobs WHERE id = ?").get(id) as {
    srt_path: string;
    output_path: string;
    video_path: string;
    output_claim: string;
  };
/** Drops the record of a move the way no running app may: without a proof. */
export const forgetMove = () => db.prepare("DELETE FROM youtube_folder_moves").run();
export const listing = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);

beforeEach(() => {
  for (const followed of readPlaylists()) removePlaylist(followed.id);
  for (const table of ["jobs", "llm_usage", "youtube_note_changes", "youtube_playlist_items", "youtube_videos"])
    db.prepare(`DELETE FROM ${table}`).run();
  forgetMove();
  for (const dir of [MEDIA, NOTES, ORIGINALS]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(NOTES, { recursive: true });
  active.clear();
  inFlightTranscriptions.clear();
});
