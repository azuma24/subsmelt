/** Compared the way a case-insensitive filesystem (macOS, Windows) would, so "AI" and "ai" are one folder. */
export const folderKey = (folder: string): string => folder.normalize("NFC").toLowerCase();

export const folderWithin = (inner: string, outer: string): boolean => inner === outer || inner.startsWith(`${outer}/`);

export function folderTakenBy<T extends { id: string; folder: string }>(
  folder: string,
  follows: readonly T[],
  exceptId: string | null = null,
): T | undefined {
  const key = folderKey(folder.trim());
  return follows.find((follow) => follow.id !== exceptId && folderKey(follow.folder) === key);
}

export type FolderNameRule = "empty" | "reserved_character" | "dot_edge" | "device_name" | "too_long" | "no_note_name";

/** A follow a message names, with what tells it apart from follows of the same title. */
export interface FollowRef {
  id: string;
  title: string;
  /** The channel most of its videos come from, when any is known. */
  channel: string | null;
  folder: string;
}

/** What to show beside a follow's title: its channel, else its folder; null when that only repeats the title. */
export function followDetail(follow: FollowRef): string | null {
  const title = folderKey(follow.title);
  return [follow.channel, follow.folder].find((detail) => detail && folderKey(detail) !== title) ?? null;
}

export type FolderMoveRefusal =
  | { code: "invalid_name"; rule: FolderNameRule }
  | { code: "same_folder" }
  | { code: "download_root" }
  | { code: "folder_in_use"; by: FollowRef }
  | { code: "target_exists"; path: string }
  | { code: "target_has_records"; path: string }
  | { code: "source_missing"; path: string }
  | { code: "backup_in_the_way"; path: string }
  | { code: "move_pending"; playlist: FollowRef }
  | { code: "busy"; work: BusyWork[] };

export interface BusyWork {
  kind: "download" | "subtitles" | "transcription" | "translation" | "transcribe_queue";
  titles: string[];
  count: number;
}

export interface FolderMovePlan {
  playlistId: string;
  mode: "whole" | "split";
  folder: { from: string; to: string };
  media: { from: string; to: string; files: number };
  notes: { from: string; to: string; files: number } | null;
  sharedWith: FollowRef[];
  refusal: FolderMoveRefusal | null;
}

export interface FolderMoveFailure {
  state: "unchanged" | "pending";
  path: string;
  cause: string;
}

/** Where one tree's files of a stopped move are, as the disk shows them now. */
export interface StoppedMoveTree {
  from: string;
  to: string;
  /** "both" when some files moved and some did not, or both folders hold files; "away" when a folder is not on disk. */
  files: "from" | "to" | "both" | "away";
}

/** A folder move that stopped before it finished; its playlist's downloads wait until it does. */
export interface StoppedFolderMove {
  /** False when the record of the move cannot be read: then nothing is known of it, and it cannot be finished. */
  readable: boolean;
  media: StoppedMoveTree | null;
  notes: StoppedMoveTree | null;
  /** What stopped it, when recorded. */
  error: string | null;
}
