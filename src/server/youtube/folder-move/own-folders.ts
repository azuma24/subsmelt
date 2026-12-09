import path from "node:path";
import { folderKey, folderWithin, type FolderNameRule } from "../../../shared/youtube-folders.js";
import { noteFolderSegments } from "../note.js";
import { downloadRel, playlistFolder } from "../playlist-folder.js";
import { findPlaylist, parseFolderName, readPlaylists, type YoutubePlaylist } from "../playlists.js";
import type { FolderPair, StoredMove } from "./move.js";

export const parentOf = (folder: string): string =>
  path.posix.dirname(folder) === "." ? "" : path.posix.dirname(folder);
export const notesFolderOf = (folder: string): string => noteFolderSegments(folder).join("/");
export const sharing = (folder: string, others: readonly YoutubePlaylist[]): YoutubePlaylist[] =>
  others.filter((other) => folderWithin(folderKey(other.folder), folderKey(folder)));
export const sharingNotes = (notes: string, others: readonly YoutubePlaylist[]): YoutubePlaylist[] =>
  others.filter((other) => folderWithin(folderKey(notesFolderOf(other.folder)), folderKey(notes)));

/** A channel folder and a playlist folder below it, straight under the YouTube download folder. */
export interface PlaceTarget {
  channel: string;
  name: string;
}

const isPlace = (raw: unknown): raw is { channel: unknown; name: unknown } =>
  typeof raw === "object" && raw !== null && "channel" in raw && "name" in raw;

export type Destination = { ok: true; folder: string } | { ok: false; rule: FolderNameRule };

/**
 * Where a move takes a playlist folder: a new last part beside it, or, for a channel and a name, the
 * two-part folder Channel/Playlist. Every part is one plain folder name, so the result cannot leave the root.
 */
export function destinationOf(from: string, raw: unknown): Destination {
  const parts = isPlace(raw) ? [raw.channel, raw.name] : [raw];
  const names: string[] = [];
  for (const part of parts) {
    const name = parseFolderName(part);
    if (!name.ok) return { ok: false, rule: name.rule };
    names.push(name.value);
  }
  const above = isPlace(raw) ? "" : parentOf(from);
  return { ok: true, folder: [above, ...names].filter(Boolean).join("/") };
}

/** True when one folder lies inside the other, so a rename of the whole folder cannot carry the move. */
export const nests = ({ from, to }: FolderPair): boolean =>
  folderKey(from) !== folderKey(to) &&
  (folderWithin(folderKey(to), folderKey(from)) || folderWithin(folderKey(from), folderKey(to)));

/** True when the stored destination is one destinationOf can give: beside the source, or Channel/Playlist. */
function ownDestination({ from, to }: FolderPair): boolean {
  if (to === from) return false;
  const parts = to.split("/");
  const beside = destinationOf(from, parts.at(-1));
  if (beside.ok && beside.folder === to) return true;
  const placed = parts.length === 2 ? destinationOf(from, { channel: parts[0], name: parts[1] }) : null;
  return placed?.ok === true && placed.folder === to;
}

/**
 * The folders in each tree that a move of a playlist folder to another name uses. A new move takes a
 * folder only where the disk has it inside the media folder; a stored one is checked by the names alone.
 */
export function foldersOf(
  folder: FolderPair,
  relOf: (name: string) => string | null = (name) => playlistFolder({ folder: name })?.rel ?? null,
): { media: FolderPair | null; notes: FolderPair | null } {
  const from = relOf(folder.from);
  const to = relOf(folder.to);
  const notes = { from: notesFolderOf(folder.from), to: notesFolderOf(folder.to) };
  return {
    media: from !== null && to !== null ? { from, to } : null,
    notes: notes.from === notes.to ? null : notes,
  };
}

const samePair = (a: FolderPair | null, b: FolderPair | null): boolean => a?.from === b?.from && a?.to === b?.to;

/**
 * The first folder a stored move names that is not its playlist's own, or null when all are. A move is
 * carried out only between the folder its playlist uses and a folder beside it under the YouTube download
 * folder, with the notes and backups folders that follow from the two; a record of anything else is not
 * a move SubSmelt made, and renaming by it would take files that belong to something else.
 */
export function foreignFolder(
  move: StoredMove,
  filed: { source: string; target: string; phase: "moving" | "committed" },
): string | null {
  if (filed.source !== move.folder.from) return filed.source;
  if (filed.target !== move.folder.to) return filed.target;
  const playlist = findPlaylist(move.playlistId);
  // The stored paths, and the playlist with them, name the new folder once the move is committed.
  const own = filed.phase === "committed" ? move.folder.to : move.folder.from;
  if (playlist?.folder !== own) return own;
  if (!ownDestination(move.folder)) return move.folder.to;
  const expected = foldersOf(move.folder, downloadRel);
  if (!expected.media || !samePair(expected.media, move.media)) return move.media.from;
  if (!samePair(expected.notes, move.notes)) return move.notes?.from ?? expected.notes!.from;
  const others = readPlaylists().filter((other) => other.id !== move.playlistId);
  // A folder taken whole while another follow saves into it would take that follow's files along.
  if (!move.split.media && sharing(move.folder.from, others).length > 0) return move.media.from;
  if (move.notes && !move.split.notes && sharingNotes(move.notes.from, others).length > 0) return move.notes.from;
  if ((move.mode === "split") !== move.split.media) return move.media.from;
  // A folder moved whole into itself would be renamed below its own name, and its files read as moved twice.
  if (nests(move.folder) && !move.split.media) return move.folder.to;
  if (move.notes && nests(move.notes) && !move.split.notes) return move.notes.to;
  return null;
}
