import type { FolderMoveFailure, FolderMoveRefusal } from "./youtube-folders.js";
import { folderKey } from "./youtube-folders.js";

/** A channel whose playlists are followed. Its folder holds one folder for each of them. */
export interface YoutubeChannel {
  /** YouTube's channel id, or "name:<name>" for a channel YouTube gave no id for. */
  key: string;
  name: string;
  /** One folder name below the YouTube download folder. It changes only when the owner renames it. */
  folder: string;
}

/** all: every followed playlist of the channel is shared. none: no playlist is. mixed: some are. */
export type ChannelSharing = "all" | "none" | "mixed";

export interface YoutubeChannelSummary extends YoutubeChannel {
  playlistIds: string[];
  sharing: ChannelSharing;
}

export function channelSharing(shared: readonly boolean[]): ChannelSharing {
  if (shared.length > 0 && shared.every(Boolean)) return "all";
  return shared.some(Boolean) ? "mixed" : "none";
}

/** True when the folder is a playlist folder straight below the channel's folder. */
export function underChannelFolder(folder: string, channelFolder: string): boolean {
  const parts = folder.split("/");
  return parts.length === 2 && folderKey(parts[0]!) === folderKey(channelFolder);
}

export type PlacementTree = "media" | "notes";

/** Why a playlist asked to move is not under its channel's folder. */
export type PlacementWait =
  /** YouTube has not named the playlist's channel; a check of the playlist asks. */
  | { code: "channel_unknown" }
  /** The disk cannot give a file a second name, so a move could replace a file another program writes meanwhile. */
  | { code: "no_hard_links"; tree: PlacementTree; path: string }
  /** The dry run of its move was not clean. */
  | { code: "refused"; refusals: FolderMoveRefusal[] }
  /** Its move started and did not finish: its playlist shows what stopped it. */
  | { code: "stopped"; failure: FolderMoveFailure | null; error: string | null }
  /** The run stopped at another playlist before this one's turn. */
  | { code: "not_run" };

export interface PlacementEntry {
  playlistId: string;
  title: string;
  channel: string | null;
  from: string;
  /** Null while the channel is not known. */
  to: string | null;
  state: "queued" | "moving" | "moved" | "waiting";
  wait: PlacementWait | null;
  /** Files, notes and correction backups the dry run counted; null before it ran. */
  files: number | null;
}

/** A playlist followed before channel folders that is still outside one. */
export interface PendingPlacement {
  playlistId: string;
  /** The Channel/Playlist folder it would move to; null while its channel is not known. */
  to: string | null;
}

/**
 * GET /api/youtube/placement: the playlists still outside a channel folder, and the last move of them a
 * person asked for. Nothing moves on its own. With `pending` empty there is nothing to migrate.
 */
export interface PlacementReport {
  running: boolean;
  /** Why the last run did not start: the download or notes folder is away or cannot be read. */
  refusal: FolderMoveRefusal | null;
  /** Playlists moved since SubSmelt started, by title. */
  moved: string[];
  /** What the last run came to for each playlist that is still pending: queued, moving, or waiting and why. */
  entries: PlacementEntry[];
  pending: PendingPlacement[];
}
