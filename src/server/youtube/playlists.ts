import type Database from "better-sqlite3";
import db from "../db.js";
import { normalizeMediaSubfolder } from "../media-paths.js";
import type { Parsed } from "../parsed.js";
import { isPlaylistId } from "./urls.js";
import {
  AUDIO_FORMATS,
  CAPTION_SOURCES,
  PLAYLIST_MODES as MODES,
  VIDEO_CODECS,
  VIDEO_CONTAINERS,
  VIDEO_HEIGHTS,
  type Backfill,
  type ChannelInclude,
  type MediaProfile,
  type PlaylistFields,
  type YoutubePlaylist,
} from "../../shared/youtube.js";

export type { Backfill, ChannelInclude, MediaProfile, PlaylistFields, YoutubePlaylist };

export const MIN_CHECK_MINUTES = 15;
const DEFAULT_CHECK_MINUTES = 60;
const MAX_CHECK_MINUTES = 7 * 24 * 60;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const oneOf = <T extends string | number>(options: readonly T[], v: unknown): v is T => options.includes(v as T);

function isPastOrTodayDate(value: unknown, today: string): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value && value <= today;
}

export function parseBackfill(value: unknown, today: string): Parsed<Backfill> {
  if (!isObj(value)) return { ok: false, error: "backfill must be an object" };
  if (value.kind === "all" || value.kind === "none") return { ok: true, value: { kind: value.kind } };
  if (value.kind === "posted_since") {
    if (!isPastOrTodayDate(value.date, today))
      return { ok: false, error: "backfill.date must be a YYYY-MM-DD date no later than today" };
    return { ok: true, value: { kind: value.kind, date: value.date } };
  }
  return { ok: false, error: "backfill.kind must be all, none or posted_since" };
}

// "Added since" needed a YouTube Data API key and was removed. A follow saved
// with it reads as "Posted since" the same date, the closest kind left.
const isRetiredBackfill = (value: unknown): value is Obj => isObj(value) && value.kind === "added_since";

function parseMedia(value: unknown): Parsed<MediaProfile> {
  if (!isObj(value)) return { ok: false, error: "media must be an object" };
  if (value.type === "audio") {
    if (!oneOf(AUDIO_FORMATS, value.format)) return { ok: false, error: "media.format must be m4a or opus" };
    return { ok: true, value: { type: "audio", format: value.format } };
  }
  if (value.type === "video") {
    if (!oneOf(VIDEO_HEIGHTS, value.maxHeight))
      return { ok: false, error: "media.maxHeight must be 480, 720, 1080, 1440 or 2160" };
    if (!oneOf(VIDEO_CODECS, value.codec)) return { ok: false, error: "media.codec must be h264, vp9, av1 or any" };
    if (!oneOf(VIDEO_CONTAINERS, value.container)) return { ok: false, error: "media.container must be mp4 or mkv" };
    return {
      ok: true,
      value: { type: "video", maxHeight: value.maxHeight, codec: value.codec, container: value.container },
    };
  }
  return { ok: false, error: "media.type must be audio or video" };
}

function parseTaskIds(value: unknown): number[] | null {
  if (!Array.isArray(value) || !value.every((id) => Number.isSafeInteger(id) && id > 0)) return null;
  return [...new Set(value as number[])];
}

/**
 * Validates the user-editable fields. `base` supplies anything the body leaves
 * out, so an edit can send only what changed; a follow passes the defaults.
 */
export function parsePlaylistFields(body: unknown, base: PlaylistFields, today: string): Parsed<PlaylistFields> {
  if (!isObj(body)) return { ok: false, error: "Request body must be a JSON object" };
  const out: PlaylistFields = { ...base };

  if (body.folder !== undefined) {
    const folder = typeof body.folder === "string" ? normalizeMediaSubfolder(body.folder) : null;
    if (!folder) return { ok: false, error: "folder must be a relative folder name" };
    out.folder = folder;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return { ok: false, error: "enabled must be true or false" };
    out.enabled = body.enabled;
  }
  if (body.mode !== undefined) {
    if (!oneOf(MODES, body.mode)) return { ok: false, error: "mode must be auto or manual" };
    out.mode = body.mode;
  }
  if (body.captions !== undefined) {
    if (!oneOf(CAPTION_SOURCES, body.captions))
      return { ok: false, error: "captions must be prefer_youtube or whisper_only" };
    out.captions = body.captions;
  }
  if (body.backfill !== undefined) {
    const backfill = parseBackfill(body.backfill, today);
    if (!backfill.ok) return backfill;
    out.backfill = backfill.value;
  }
  if (body.media !== undefined) {
    const media = parseMedia(body.media);
    if (!media.ok) return media;
    out.media = media.value;
  }
  if (body.subtitleTaskIds !== undefined) {
    const ids = parseTaskIds(body.subtitleTaskIds);
    if (!ids) return { ok: false, error: "subtitleTaskIds must be an array of task ids" };
    out.subtitleTaskIds = ids;
  }
  if (body.checkEveryMinutes !== undefined) {
    const minutes = body.checkEveryMinutes;
    if (
      typeof minutes !== "number" ||
      !Number.isInteger(minutes) ||
      minutes < MIN_CHECK_MINUTES ||
      minutes > MAX_CHECK_MINUTES
    ) {
      return {
        ok: false,
        error: `checkEveryMinutes must be a whole number from ${MIN_CHECK_MINUTES} to ${MAX_CHECK_MINUTES}`,
      };
    }
    out.checkEveryMinutes = minutes;
  }
  if (body.include !== undefined) {
    const include = body.include;
    if (!isObj(include) || typeof include.shorts !== "boolean" || typeof include.live !== "boolean") {
      return { ok: false, error: "include must have shorts and live set to true or false" };
    }
    out.include = { shorts: include.shorts, live: include.live };
  }
  if (body.secondBrainExport !== undefined) {
    if (typeof body.secondBrainExport !== "boolean")
      return { ok: false, error: "secondBrainExport must be true or false" };
    out.secondBrainExport = body.secondBrainExport;
  }
  return { ok: true, value: out };
}

export function defaultPlaylistFields(folder: string): PlaylistFields {
  return {
    folder,
    enabled: true,
    mode: "auto",
    backfill: { kind: "none" },
    media: { type: "audio", format: "m4a" },
    captions: "prefer_youtube",
    subtitleTaskIds: [],
    checkEveryMinutes: DEFAULT_CHECK_MINUTES,
    include: { shorts: false, live: false },
    secondBrainExport: false,
  };
}

/** A folder name made from a playlist title: path separators and characters Windows refuses become spaces. */
export function folderFromTitle(title: string, id: string): string {
  const cleaned = title
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what a folder name must not contain
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return normalizeMediaSubfolder(cleaned.slice(0, 80)) ?? id;
}

/** Parses the youtube_playlists setting config.json held before follows moved to the database, dropping entries that no longer validate. */
export function parseStoredPlaylists(raw: string): YoutubePlaylist[] {
  let data: unknown;
  try {
    data = JSON.parse(raw || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const playlists: YoutubePlaylist[] = [];
  for (const entry of data) {
    if (!isObj(entry) || typeof entry.id !== "string" || !isPlaylistId(entry.id)) continue;
    const playlist = readPlaylist(
      entry.id,
      typeof entry.title === "string" ? entry.title : entry.id,
      entry,
      entry.subtitleTaskIds,
    );
    if (playlist) playlists.push(playlist);
  }
  return playlists;
}

function readPlaylist(id: string, title: string, follow: Obj, subtitleTaskIds: unknown): YoutubePlaylist | null {
  // A second-brain choice that is not true or false reads as off, rather than dropping the follow.
  const { secondBrainExport, ...rest } = follow;
  const current = typeof secondBrainExport === "boolean" ? follow : rest;
  const stored = isRetiredBackfill(current.backfill)
    ? { ...current, backfill: { kind: "posted_since", date: current.backfill.date } }
    : current;
  const fields = parsePlaylistFields(
    { ...stored, subtitleTaskIds },
    defaultPlaylistFields(folderFromTitle(title, id)),
    "9999-12-31",
  );
  return fields.ok ? { id, title, ...fields.value } : null;
}

interface PlaylistRow {
  id: string;
  title: string;
  follow: string;
  task_ids: string;
}

const FOLLOWED = `
  SELECT p.id, p.title, p.follow,
    (SELECT json_group_array(task_id) FROM (SELECT task_id FROM youtube_playlist_tasks t WHERE t.playlist_id = p.id ORDER BY t.position)) AS task_ids
  FROM youtube_playlists p WHERE p.follow IS NOT NULL`;
const selectFollowed = db.prepare(`${FOLLOWED} ORDER BY p.position`);
const selectFollowedById = db.prepare(`${FOLLOWED} AND p.id = ?`);

function fromRow(row: PlaylistRow): YoutubePlaylist | null {
  let follow: unknown;
  try {
    follow = JSON.parse(row.follow);
  } catch {
    return null;
  }
  return isObj(follow) ? readPlaylist(row.id, row.title, follow, JSON.parse(row.task_ids)) : null;
}

/** The followed playlists, in the order they were followed. */
export function readPlaylists(): YoutubePlaylist[] {
  return (selectFollowed.all() as PlaylistRow[]).map(fromRow).filter((playlist) => playlist !== null);
}

export function findPlaylist(id: string): YoutubePlaylist | undefined {
  const row = selectFollowedById.get(id) as PlaylistRow | undefined;
  return (row && fromRow(row)) ?? undefined;
}

/**
 * Stores one follow and the tasks it makes subtitles with, in their order.
 * A task id with no task is left out, as deleting a task takes it off.
 */
export function insertPlaylistRow(database: Database.Database, playlist: YoutubePlaylist, position: number): void {
  const { id, title, subtitleTaskIds, ...follow } = playlist;
  database
    .prepare(
      `INSERT INTO youtube_playlists (id, title, position, follow) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET title = excluded.title, position = excluded.position, follow = excluded.follow`,
    )
    .run(id, title, position, JSON.stringify(follow));
  database.prepare("DELETE FROM youtube_playlist_tasks WHERE playlist_id = ?").run(id);
  const link = database.prepare(
    "INSERT INTO youtube_playlist_tasks (playlist_id, task_id, position) SELECT ?, id, ? FROM tasks WHERE id = ?",
  );
  for (const [index, taskId] of subtitleTaskIds.entries()) link.run(id, index, taskId);
}

const selectPosition = db.prepare("SELECT position FROM youtube_playlists WHERE id = ? AND follow IS NOT NULL").pluck();
const selectNextPosition = db.prepare("SELECT IFNULL(MAX(position), -1) + 1 FROM youtube_playlists").pluck();

/** Saves a follow in its place, or after the others when it is new. */
export const savePlaylist = db.transaction((playlist: YoutubePlaylist): void => {
  const position = (selectPosition.get(playlist.id) ?? selectNextPosition.get()) as number;
  insertPlaylistRow(db, playlist, position);
});

const unfollow = db.prepare("UPDATE youtube_playlists SET follow = NULL WHERE id = ? AND follow IS NOT NULL");
const forgetTasks = db.prepare("DELETE FROM youtube_playlist_tasks WHERE playlist_id = ?");

/** Unfollows. The row stays for the videos already stored under it. */
export const removePlaylist = db.transaction((id: string): boolean => {
  if (unfollow.run(id).changes === 0) return false;
  forgetTasks.run(id);
  return true;
});

export function nextCheckAt(playlist: YoutubePlaylist, lastCheckedAt: string | null): string | null {
  if (!playlist.enabled) return null;
  if (!lastCheckedAt) return new Date(0).toISOString();
  return new Date(Date.parse(lastCheckedAt) + playlist.checkEveryMinutes * 60_000).toISOString();
}
