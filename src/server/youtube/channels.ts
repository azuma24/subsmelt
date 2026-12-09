import db from "../db.js";
import { folderKey } from "../../shared/youtube-folders.js";
import {
  channelSharing,
  underChannelFolder,
  type YoutubeChannel,
  type YoutubeChannelSummary,
} from "../../shared/youtube-channels.js";
import { safeNoteName } from "./note.js";
import { folderFromTitle, parseFolderName, type YoutubePlaylist } from "./playlists.js";
import { isChannelUploads } from "./urls.js";

/**
 * youtube_channels: one row for each channel a followed playlist belongs to, with the folder its playlists
 * are kept under. youtube_playlist_channels: the channel of a playlist, and when the playlist was put in
 * its Channel/Playlist folder; no row, or no placed_at, means the playlist still waits for that move.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS youtube_channels (
    key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    folder TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS youtube_playlist_channels (
    playlist_id TEXT PRIMARY KEY,
    channel_key TEXT,
    placed_at TEXT
  )
`);

/** What a listing says of the channel a playlist belongs to. */
export interface ChannelSeen {
  channelId: string | null;
  channel: string | null;
}

const NAME_KEY = "name:";
/** The folder of a channel's own uploads, and of a playlist whose folder already has its channel's name. */
export const UPLOADS_FOLDER = "Videos";

/** What tells one channel from another: YouTube's id, and only without one its name. */
export function channelKey({ channelId, channel }: ChannelSeen): string | null {
  if (channelId?.trim()) return channelId.trim();
  return channel?.trim() ? `${NAME_KEY}${folderKey(channel.trim())}` : null;
}

const selectChannels = db.prepare("SELECT key, name, folder FROM youtube_channels ORDER BY name COLLATE NOCASE, key");
const selectChannel = db.prepare("SELECT key, name, folder FROM youtube_channels WHERE key = ?");
const insertChannel = db.prepare("INSERT INTO youtube_channels (key, name, folder) VALUES (?, ?, ?)");
const updateName = db.prepare("UPDATE youtube_channels SET name = ? WHERE key = ?");
const updateKey = db.prepare("UPDATE youtube_channels SET key = ? WHERE key = ?");
const updateFolder = db.prepare("UPDATE youtube_channels SET folder = ? WHERE key = ?");
const rekeyPlaylists = db.prepare("UPDATE youtube_playlist_channels SET channel_key = ? WHERE channel_key = ?");
const selectLink = db.prepare("SELECT channel_key, placed_at FROM youtube_playlist_channels WHERE playlist_id = ?");
const upsertChannelOf = db.prepare(
  `INSERT INTO youtube_playlist_channels (playlist_id, channel_key) VALUES (?, ?)
   ON CONFLICT (playlist_id) DO UPDATE SET channel_key = excluded.channel_key`,
);
const upsertPlaced = db.prepare(
  `INSERT INTO youtube_playlist_channels (playlist_id, placed_at) VALUES (?, ?)
   ON CONFLICT (playlist_id) DO UPDATE SET placed_at = excluded.placed_at`,
);
const clearPlaced = db.prepare("UPDATE youtube_playlist_channels SET placed_at = NULL WHERE playlist_id = ?");
const deleteLink = db.prepare("DELETE FROM youtube_playlist_channels WHERE playlist_id = ?");

export const readChannels = (): YoutubeChannel[] => selectChannels.all() as YoutubeChannel[];
export const findChannel = (key: string): YoutubeChannel | undefined =>
  selectChannel.get(key) as YoutubeChannel | undefined;

interface Link {
  channel_key: string | null;
  placed_at: string | null;
}
const linkOf = (playlistId: string) => selectLink.get(playlistId) as Link | undefined;

export function channelOf(playlistId: string): YoutubeChannel | null {
  const key = linkOf(playlistId)?.channel_key;
  return (key && findChannel(key)) || null;
}

/** Two folder names are one folder when a disk that ignores case, or the notes folder, would merge them. */
const sameFolder = (a: string, b: string): boolean =>
  folderKey(a) === folderKey(b) || folderKey(safeNoteName(a)) === folderKey(safeNoteName(b));

/** The channel that keeps its playlists in this folder, apart from the one named. */
export const channelUsing = (folder: string, exceptKey: string | null = null): YoutubeChannel | undefined =>
  readChannels().find((channel) => channel.key !== exceptKey && sameFolder(channel.folder, folder));

/** A folder name for a channel that no other channel uses: its name made safe, numbered when taken. */
function freeChannelFolder(name: string, key: string): string {
  const base = folderFromTitle(safeNoteName(name).normalize("NFC"), "Channel");
  const usable = parseFolderName(base).ok ? base : "Channel";
  for (let n = 1; ; n++) {
    const folder = n === 1 ? usable : `${usable} (${n})`;
    if (!channelUsing(folder, key)) return folder;
  }
}

/** The channel a listing names, as it is or as it would be recorded; nothing is written. */
export function channelSeen(seen: ChannelSeen): YoutubeChannel | null {
  const key = channelKey(seen);
  const name = seen.channel?.trim();
  if (!key || !name) return null;
  const known =
    findChannel(key) ?? (key.startsWith(NAME_KEY) ? undefined : findChannel(`${NAME_KEY}${folderKey(name)}`));
  return known ?? { key, name, folder: freeChannelFolder(name, key) };
}

/**
 * Records the channel a listing names for a playlist. A channel seen for the first time gets its folder
 * here; a channel that renamed itself keeps the folder it has. Returns the channel, or null when the
 * listing names none.
 */
export const learnChannel = db.transaction((playlistId: string, seen: ChannelSeen): YoutubeChannel | null => {
  const key = channelKey(seen);
  const name = seen.channel?.trim();
  if (!key || !name) return null;
  // A listing that leaves the id out names the channel the playlist already has, not a second one.
  const linked = channelOf(playlistId);
  if (key.startsWith(NAME_KEY) && linked && folderKey(linked.name) === folderKey(name)) return linked;
  // A channel first known by its name alone is the same channel once YouTube gives its id.
  const byName = key.startsWith(NAME_KEY) ? undefined : findChannel(`${NAME_KEY}${folderKey(name)}`);
  if (byName && !findChannel(key)) {
    updateKey.run(key, byName.key);
    rekeyPlaylists.run(key, byName.key);
  }
  const known = findChannel(key);
  if (!known) insertChannel.run(key, name, freeChannelFolder(name, key));
  else if (known.name !== name) updateName.run(name, key);
  if (linkOf(playlistId)?.channel_key !== key) upsertChannelOf.run(playlistId, key);
  return findChannel(key)!;
});

export const isPlaced = (playlistId: string): boolean => Boolean(linkOf(playlistId)?.placed_at);

/** The playlist is where it belongs, or the owner chose its folder: it is never moved on its own again. */
export function markPlaced(playlistId: string, now: string): void {
  upsertPlaced.run(playlistId, now);
}

export function forgetPlaylistChannel(playlistId: string): void {
  deleteLink.run(playlistId);
}

/** The followed playlists that still wait to be put in a Channel/Playlist folder, in their order. */
export const waitingPlaylists = (follows: readonly YoutubePlaylist[]): YoutubePlaylist[] =>
  follows.filter((playlist) => !isPlaced(playlist.id));

export type ChannelRename =
  | { ok: true; channel: YoutubeChannel; waiting: string[] }
  | { ok: false; code: "invalid_name"; error: string }
  | { ok: false; code: "same_folder" | "respelled" }
  | { ok: false; code: "folder_in_use"; by: YoutubeChannel };

/**
 * Gives a channel another folder. Its playlists that are in the old folder wait again to be placed, so
 * the same recorded move that placed them carries each one over. A change of case or spelling alone is
 * refused: the folder on disk would keep its old spelling, where a reading by exact names misses it.
 */
export const renameChannelFolder = db.transaction(
  (key: string, raw: unknown, follows: readonly YoutubePlaylist[]): ChannelRename => {
    const channel = findChannel(key)!;
    const name = parseFolderName(raw);
    if (!name.ok) return { ok: false, code: "invalid_name", error: name.error };
    if (name.value === channel.folder) return { ok: false, code: "same_folder" };
    if (sameFolder(name.value, channel.folder)) return { ok: false, code: "respelled" };
    const other = channelUsing(name.value, key);
    if (other) return { ok: false, code: "folder_in_use", by: other };
    const waiting = follows
      .filter(
        (playlist) => linkOf(playlist.id)?.channel_key === key && underChannelFolder(playlist.folder, channel.folder),
      )
      .map((playlist) => playlist.id);
    updateFolder.run(name.value, key);
    for (const playlistId of waiting) clearPlaced.run(playlistId);
    return { ok: true, channel: findChannel(key)!, waiting };
  },
);

/** The channels of the followed playlists, each with its playlists and whether they are shared. */
export function channelSummaries(follows: readonly YoutubePlaylist[]): YoutubeChannelSummary[] {
  return readChannels().flatMap((channel) => {
    const own = follows.filter((playlist) => linkOf(playlist.id)?.channel_key === channel.key);
    if (own.length === 0) return [];
    return [
      {
        ...channel,
        playlistIds: own.map((playlist) => playlist.id),
        sharing: channelSharing(own.map((playlist) => playlist.secondBrainExport)),
      },
    ];
  });
}

/** Whether a playlist of the channel followed now starts shared: every playlist of it already followed is. */
export function sharedByDefault(key: string, follows: readonly YoutubePlaylist[]): boolean {
  return channelSummaries(follows).find((channel) => channel.key === key)?.sharing === "all";
}

/** The channel id of a followed channel, which its uploads playlist id carries. */
export const uploadsChannelId = (playlistId: string): string | null =>
  isChannelUploads(playlistId) ? `UC${playlistId.slice(2)}` : null;
