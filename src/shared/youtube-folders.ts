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

export type FolderMoveTree = "media" | "notes" | "originals";

/** What a move to a name would relocate, and every reason it would be refused; reading it changes nothing. */
export interface FolderMovePlan {
  playlistId: string;
  mode: "whole" | "split";
  folder: { from: string; to: string };
  media: { from: string; to: string; files: number };
  notes: { from: string; to: string; files: number } | null;
  /** Correction backups that move with the media. */
  backups: number;
  /** The size of every file the move lists. */
  bytes: number;
  sharedWith: FollowRef[];
  /** The first of refusals, or null when the move can go ahead. */
  refusal: FolderMoveRefusal | null;
  refusals: FolderMoveRefusal[];
}

export interface FolderMoveFailure {
  state: "unchanged" | "pending";
  path: string;
  cause: string;
}

/** A folder move that has not finished: running now, or stopped. Its playlist's downloads wait until it does. */
export interface StoppedFolderMove {
  from: string;
  to: string;
  /** Set while the move is renaming files in this process. */
  running: { done: number; total: number } | null;
  /** What stopped it, when recorded. */
  error: string | null;
}

/** How many of a move's listed files are where, as the disk shows them. */
export interface FolderMoveFiles {
  total: number;
  /** Only where they were. */
  old: number;
  /** Only where they go. */
  new: number;
  /** The same file at both ends. */
  both: number;
  /** Not moved, with another file of the name where they go. */
  blocked: number;
  /** A file of the name is there, but not the one the move listed. */
  changed: number;
  /** At neither end. */
  missing: number;
}

/** The files the records name, checked on disk by name; forgetting a move needs every one of them there. */
export interface ForgetSurvey {
  resolved: number;
  /** tree is null, and the folder a full path, when the move's record cannot be read. */
  unresolved: { tree: FolderMoveTree | null; folder: string; files: number }[];
}

/** A stopped move read from the disk: what Finish move would find and what Forget this move would do. */
export interface FolderMoveReport {
  /** False when the record of the move cannot be read: then only the playlist's own rows are known. */
  readable: boolean;
  files: FolderMoveFiles | null;
  /** True when every listed file is provably at exactly one end, so the move can be completed. */
  canFinish: boolean;
  /** The folders in which files that keep the move from finishing were expected, with how many. */
  unproven: { tree: FolderMoveTree; from: string; to: string; files: number }[];
  forget: ForgetSurvey;
  error: string | null;
}
