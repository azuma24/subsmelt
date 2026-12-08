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

export type FolderMoveRefusal =
  | { code: "invalid_name"; rule: FolderNameRule }
  | { code: "same_folder" }
  | { code: "download_root" }
  | { code: "folder_in_use"; by: { id: string; title: string } }
  | { code: "target_exists"; path: string }
  | { code: "target_has_records"; path: string }
  | { code: "source_missing"; path: string }
  | { code: "move_pending"; playlist: { id: string; title: string } }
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
  sharedWith: { id: string; title: string }[];
  refusal: FolderMoveRefusal | null;
}

export interface FolderMoveFailure {
  state: "unchanged" | "pending";
  path: string;
  cause: string;
}
