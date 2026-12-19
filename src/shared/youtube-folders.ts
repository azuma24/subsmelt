/** A media subfolder as the server names it: no empty, leading or trailing parts. */
export const folderPath = (folder: string) => folder.split("/").filter(Boolean).join("/");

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
  /** Another playlist's unfinished move uses the folder, at either end. */
  | { code: "folder_reserved"; playlist: FollowRef }
  | { code: "symlink"; path: string }
  /** The disk holds a folder on the way under another spelling of the same name, such as another case. */
  | { code: "spelled_otherwise"; path: string }
  /** The disk refused to say what is at the path. A folder that cannot be read is never taken for an empty one. */
  | { code: "unreadable"; path: string; system: string }
  /** The download or notes folder is missing or empty, as an unmounted volume is. */
  | { code: "volume_away"; tree: "media" | "notes"; path: string }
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

/**
 * Why a move stopped at a path. The page says each in the reader's language; `system` is the operating
 * system's or the database's own message, which stays as it came.
 */
export type FolderMoveCause =
  /** The file is in a state Finish move cannot go on from, and so are `more` others. */
  | { code: "missing" | "changed" | "both" | "blocked" | "shadowed" | "conflict"; more: number }
  | { code: "not_at_new" }
  /** Something holds the path the file would move to. */
  | { code: "path_taken" }
  /** A file that had both names is no longer one file under both. */
  | { code: "not_one_file" }
  /** The path is a link, or is reached through one. */
  | { code: "link" }
  | { code: "unreadable"; system: string }
  /** The stored paths could not be rewritten. */
  | { code: "records"; system: string }
  /** The files moved and the stored paths follow them, but what is kept outside the database was not saved. */
  | { code: "unsaved"; system: string }
  | { code: "system"; system: string };

export interface FolderMoveFailure {
  /** unchanged: every file is back and the record is gone. pending: the move waits on its playlist. */
  state: "unchanged" | "pending";
  path: string;
  cause: FolderMoveCause;
}

/** Why the record of a move cannot be read. Such a move is never carried out. */
export type FolderMoveRecordFault =
  | { code: "json"; system: string }
  | { code: "version"; found: string; reads: number }
  | { code: "shape" }
  | { code: "playlist" }
  /** It names folders that are not this playlist's own. */
  | { code: "folders"; folder: string }
  | { code: "files"; file: string };

/** A folder move that has not finished: running now, or stopped. Its playlist's downloads wait until it does. */
export interface StoppedFolderMove {
  from: string;
  to: string;
  /** Set while the move is renaming files in this process. */
  running: { done: number; total: number } | null;
}

export type FolderMoveFileState =
  /** Where it was, with its new path free. */
  | "old"
  /** Where it goes, with its old path free. */
  | "new"
  /** One file under both names: a rename cut short, which Finish move completes. */
  | "linked"
  /** The same file at both ends, as two files. */
  | "both"
  /** Where it was, with something else at its new path. */
  | "blocked"
  /** Where it goes, with something else at its old path. */
  | "shadowed"
  /** Its old path holds another file than the one listed; its new path is free. */
  | "changed_old"
  /** Its new path holds another file than the one listed; its old path is free. */
  | "changed_new"
  /** Both paths are held, neither by the file listed. */
  | "conflict"
  /** At neither end. */
  | "missing";

export type FolderMoveFiles = { total: number } & Record<FolderMoveFileState, number>;

export const NAMED_FILES_SHOWN = 20;

/** Files by name: the first NAMED_FILES_SHOWN of them, as paths below the media or notes folder, and how many there are. */
export interface NamedFiles {
  count: number;
  names: string[];
}

/** What "Finish with what is there" would do, read from the disk. Each listed file is in exactly one list. */
export interface FinishAsFoundPlan {
  /** Sent back with the request, so the move does what this plan showed or nothing. */
  token: string;
  /** Still at their old path, as listed: they are moved. */
  move: NamedFiles;
  /** Not the files the move listed: kept, at the new folder (moved there when still at the old one). */
  changed: NamedFiles;
  /** At neither end: their videos show Files missing. */
  missing: NamedFiles;
  /** Two files hold one name between the folders: while any is listed here, nothing is done. */
  competing: NamedFiles;
  /** Why it cannot run now, apart from competing files. */
  refusal: FolderMoveRefusal | null;
}

export interface FolderMoveReport {
  /** False when the record of the move cannot be read: then only the playlist's own rows are known. */
  readable: boolean;
  /** Why the disk could not be read; then `files` is null and no way out is offered but to check again. */
  blocked: FolderMoveRefusal | null;
  /** Null when the record or the disk cannot be read. */
  files: FolderMoveFiles | null;
  /** True when every listed file is at exactly one end with the other free, so Finish move completes it. */
  canFinish: boolean;
  stoppedBy: { state: FolderMoveFileState; files: NamedFiles }[];
  /** Null when the record or the disk cannot be read. */
  asFound: FinishAsFoundPlan | null;
  /** Forget this move: allowed when no file of the move is in the folder the records do not name. */
  forget: {
    allowed: boolean;
    /**
     * in_other_folder: files of the move sit where the records do not point. not_on_disk: files the rows
     * name are gone. unreadable: a folder could not be read. unknown_folders: the record does not say
     * which folders the move used, so the other folder cannot be looked into.
     */
    reason: "in_other_folder" | "not_on_disk" | "volume_away" | "unreadable" | "unknown_folders" | null;
    files: NamedFiles;
  };
  /** Why the record cannot be read; null for a readable one. */
  fault: FolderMoveRecordFault | null;
}
