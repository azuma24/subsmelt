import path from "node:path";
import { diskPath } from "./disk.js";
import type { ManifestEntry, Roots, Tree } from "./manifest.js";
import { belongsToStem } from "../file-names.js";

export interface FolderPair {
  from: string;
  to: string;
}

export interface StoredMove {
  playlistId: string;
  mode: "whole" | "split";
  folder: FolderPair;
  media: FolderPair;
  notes: FolderPair | null;
  split: { media: boolean; notes: boolean };
  videoIds: string[];
  /** The names the videos' files share, "<title>" before their extensions; absent in a record from before 1.0.5. */
  stems?: string[];
  /** Every file the move relocates, written before the first one moves. */
  entries: ManifestEntry[];
}

/** The folders a tree's files move between, and whether only this follow's files in them move. */
export function treeOf(move: StoredMove, tree: Tree): { folders: FolderPair | null; split: boolean } {
  return tree === "notes"
    ? { folders: move.notes, split: move.split.notes }
    : { folders: move.media, split: move.split.media };
}

export const isInside = (rel: string) =>
  rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);

// Downloads are named "<title>.<ext>", before 1.0.5 "<title> [<id>].<ext>"; notes "<title> (<id>).md", or "<id>.md" alone.
const MEDIA_IDS = /\[([^[\]]+)\]\./g;
const NOTE_ID = /\(([^()]+)\)\.md$/;
const BARE_NOTE_ID = /^(.+)\.md$/;

/** What names a follow's files: its video ids, and the names its downloads have. */
export interface VideoKeys {
  ids: ReadonlySet<string>;
  stems: readonly string[];
}

// Read once per move: a split move matches thousands of names and rows against its video ids.
const keySets = new WeakMap<StoredMove, VideoKeys>();
function keysOf(move: StoredMove): VideoKeys {
  const known = keySets.get(move);
  if (known) return known;
  const keys = { ids: new Set(move.videoIds), stems: move.stems ?? [] };
  keySets.set(move, keys);
  return keys;
}

/** True when the name is one of the videos' downloads or carries one of their ids, which is how a shared folder is split. */
export function namesVideo(tree: Tree, name: string, keys: VideoKeys): boolean {
  const { ids } = keys;
  if (tree !== "notes")
    return (
      keys.stems.some((stem) => belongsToStem(name, stem)) ||
      [...name.matchAll(MEDIA_IDS)].some((match) => ids.has(match[1]!))
    );
  return [NOTE_ID.exec(name)?.[1], BARE_NOTE_ID.exec(name)?.[1]].some((id) => id !== undefined && ids.has(id));
}

export const ownFile = (tree: Tree, name: string, move: StoredMove): boolean => namesVideo(tree, name, keysOf(move));

/** Where a stored path under the old folder belongs after the move; null when the move does not own it. */
export function movedPath(move: StoredMove, roots: Roots, tree: Tree, file: string): string | null {
  const { folders, split } = treeOf(move, tree);
  if (!folders) return null;
  const rel = path.relative(diskPath(roots, tree, folders.from), file);
  if (!isInside(rel)) return null;
  if (split && (rel.includes(path.sep) || !ownFile(tree, rel, move))) return null;
  return path.join(diskPath(roots, tree, folders.to), rel);
}
