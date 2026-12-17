import path from "node:path";
import { z } from "zod";
import { correctionOriginalsRoot } from "../../corrections.js";
import db from "../../db.js";
import type { FolderMoveHold } from "../../folder-move-lock.js";
import { MEDIA_DIR } from "../../scanner.js";
import { folderKey, folderWithin, type FolderMoveRecordFault } from "../../../shared/youtube-folders.js";
import { downloadRel } from "../playlist-folder.js";
import { findPlaylist } from "../playlists.js";
import { recordFaultAnswer } from "./answers.js";
import type { BackProof, MovedProof, SettledProof, UnmovedProof } from "./classify.js";
import type { ResolvedProof } from "./forget.js";
import { TREES, type ManifestEntry } from "./manifest.js";
import { treeOf, type StoredMove } from "./move.js";
import { foreignFolder, notesFolderOf } from "./own-folders.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS youtube_folder_moves (
    playlist_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    move TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('moving', 'committed')),
    started_at TEXT NOT NULL,
    error TEXT
  )
`);

export type Phase = "moving" | "committed";

export type Intent =
  | { kind: "readable"; playlistId: string; move: StoredMove; phase: Phase; error: string | null }
  | { kind: "unreadable"; playlistId: string; fault: FolderMoveRecordFault; error: string };

/** What every caller may know of a move without reading its manifest. */
export interface PendingMove {
  playlistId: string;
  source: string;
  target: string;
  phase: Phase;
  error: string | null;
}

export const RECORD_VERSION = 4;
const pair = z.object({ from: z.string(), to: z.string() });
// A file is stored once, by its path below the folder it moves out of: both ends follow from the folders.
const file = z.tuple([z.string(), z.number(), z.number()]);
const record = z.object({
  version: z.literal(RECORD_VERSION),
  playlistId: z.string(),
  mode: z.enum(["whole", "split"]),
  folder: pair,
  media: pair,
  notes: pair.nullable(),
  split: z.object({ media: z.boolean(), notes: z.boolean() }),
  videoIds: z.array(z.string()),
  stems: z.array(z.string()).optional(),
  files: z.object({ media: z.array(file), notes: z.array(file), originals: z.array(file) }),
});
type StoredRecord = z.infer<typeof record>;

function toRecord(move: StoredMove): StoredRecord {
  const { entries, ...rest } = move;
  const files: StoredRecord["files"] = { media: [], notes: [], originals: [] };
  for (const entry of entries) {
    const from = treeOf(move, entry.tree).folders!.from;
    files[entry.tree].push([entry.from.slice(from.length + 1), entry.size, entry.mtimeMs]);
  }
  return { version: RECORD_VERSION, ...rest, files };
}

export const staysInside = (rel: string): boolean =>
  !rel.includes("\0") &&
  !path.posix.isAbsolute(rel) &&
  !path.win32.isAbsolute(rel) &&
  rel.split("/").every((part) => part !== "" && part !== "." && part !== "..");

type Filed = Pick<Row, "source" | "target" | "phase">;

function fromRecord(
  { version: _version, files, ...rest }: StoredRecord,
  filed: Filed,
): StoredMove | FolderMoveRecordFault {
  const move: StoredMove = { ...rest, entries: [] };
  // Its own folders follow from two valid names by the settings, so none of them can leave the roots.
  const foreign = foreignFolder(move, filed);
  if (foreign !== null) return { code: "folders", folder: foreign };
  for (const tree of TREES) {
    const { folders } = treeOf(move, tree);
    if (!folders && files[tree].length > 0) return { code: "files", file: tree };
    for (const [name, size, mtimeMs] of files[tree]) {
      if (!staysInside(name)) return { code: "files", file: name };
      const entry: ManifestEntry = {
        tree,
        from: `${folders!.from}/${name}`,
        to: `${folders!.to}/${name}`,
        size,
        mtimeMs,
      };
      move.entries.push(entry);
    }
  }
  return move;
}

function parseMove(row: Row): StoredMove | FolderMoveRecordFault {
  let value: unknown;
  try {
    value = JSON.parse(row.move);
  } catch (error) {
    return { code: "json", system: error instanceof Error ? error.message : String(error) };
  }
  const version = (value as { version?: unknown } | null)?.version;
  if (version !== RECORD_VERSION)
    return { code: "version", found: JSON.stringify(version) ?? "none", reads: RECORD_VERSION };
  const parsed = record.safeParse(value);
  if (!parsed.success) return { code: "shape" };
  if (parsed.data.playlistId !== row.playlist_id) return { code: "playlist" };
  return fromRecord(parsed.data, row);
}

interface Row {
  playlist_id: string;
  source: string;
  target: string;
  move: string;
  phase: Phase;
  error: string | null;
}

function intentOf(row: Row): Intent {
  const move = parseMove(row);
  if ("code" in move)
    return { kind: "unreadable", playlistId: row.playlist_id, fault: move, error: recordFaultAnswer(move) };
  return { kind: "readable", playlistId: row.playlist_id, move, phase: row.phase, error: row.error };
}

const pathKeyOf = (file: string) => folderKey(path.resolve(file).split(path.sep).join("/"));

function coverOf(row: Row, intent: Intent): FolderMoveHold["covers"] {
  const move = intent.kind === "readable" ? intent.move : null;
  // By the names alone: a link put at a folder must not take the folder out of the hold.
  const from = move ? move.media.from : downloadRel(row.source);
  const to = move ? move.media.to : downloadRel(row.target);
  const ends = [MEDIA_DIR, correctionOriginalsRoot()].map((root) => ({
    from: from === null ? null : pathKeyOf(path.join(root, from)),
    to: to === null ? null : pathKeyOf(path.join(root, to)),
  }));
  // By the key of the name, as the folders are: a writer may spell a file's name in another case.
  const ownIds = new Set(move?.videoIds.map(folderKey));
  const ownStems = (move?.stems ?? []).map(folderKey);
  const own = (name: string) =>
    ownStems.some((stem) => name.startsWith(`${stem}.`)) ||
    [...name.matchAll(/\[([^[\]]+)\]\./g)].some((match) => ownIds.has(match[1]!));
  return (file) => {
    const key = pathKeyOf(file);
    return ends.some(({ from, to }) => {
      if (to !== null && folderWithin(key, to)) return true;
      if (from === null || !folderWithin(key, from) || key === from) return false;
      if (!move?.split.media) return true;
      const below = key.slice(from.length + 1);
      return !below.includes("/") && own(below);
    });
  };
}

const selectAll = db.prepare("SELECT playlist_id, source, target, move, phase, error FROM youtube_folder_moves");
const selectOne = db.prepare(
  "SELECT playlist_id, source, target, move, phase, error FROM youtube_folder_moves WHERE playlist_id = ?",
);
const PENDING = "SELECT playlist_id AS playlistId, source, target, phase, error FROM youtube_folder_moves";
const selectPending = db.prepare(`${PENDING} ORDER BY started_at, playlist_id`);
const selectPendingOne = db.prepare(`${PENDING} WHERE playlist_id = ?`);
const insert = db.prepare(
  `INSERT INTO youtube_folder_moves (playlist_id, source, target, move, phase, started_at)
   VALUES (?, ?, ?, ?, 'moving', ?)`,
);
const remove = db.prepare("DELETE FROM youtube_folder_moves WHERE playlist_id = ?");
const committed = db.prepare("UPDATE youtube_folder_moves SET phase = 'committed' WHERE playlist_id = ?");
const stopped = db.prepare("UPDATE youtube_folder_moves SET error = ? WHERE playlist_id = ?");

const selectStamps = db.prepare(
  "SELECT playlist_id || char(10) || started_at || char(10) || phase || char(10) || length(move) FROM youtube_folder_moves ORDER BY playlist_id",
);
let held: { stamp: string; holds: readonly FolderMoveHold[] } = { stamp: "", holds: [] };

/** The hold of every move that has a record. The lock reads it from here, so no writer can ask before it is there. */
export function recordedHolds(): readonly FolderMoveHold[] {
  const stamp = (selectStamps.pluck().all() as string[]).join("\n\n");
  if (stamp === held.stamp) return held.holds;
  const holds = (selectAll.all() as Row[]).map((row) => ({
    playlistId: row.playlist_id,
    title: findPlaylist(row.playlist_id)?.title ?? row.playlist_id,
    covers: coverOf(row, intentOf(row)),
  }));
  held = { stamp, holds };
  return holds;
}

/**
 * Every folder the record names, below the media folder and below the notes folder, read as far as it can
 * be read. For looking into only: a record that cannot be read is never carried out.
 */
export function foldersNamed(playlistId: string): { media: string[]; notes: string[] } {
  const row = selectOne.get(playlistId) as Row | undefined;
  const media = new Set<string>();
  const notes = new Set<string>();
  for (const folder of row ? [row.source, row.target] : []) {
    if (!staysInside(folder)) continue;
    const rel = downloadRel(folder);
    if (rel) media.add(rel);
    notes.add(notesFolderOf(folder));
  }
  let stored: unknown = null;
  try {
    stored = JSON.parse(row?.move ?? "null");
  } catch {
    // Its own columns are then all that names its folders.
  }
  const pairOf = (key: "media" | "notes") => pair.safeParse((stored as Record<string, unknown> | null)?.[key]);
  for (const [key, into] of [
    ["media", media],
    ["notes", notes],
  ] as const) {
    const named = pairOf(key);
    if (named.success) for (const folder of [named.data.from, named.data.to]) into.add(folder);
  }
  const usable = (folders: Set<string>) => [...folders].filter((folder) => folder !== "" && staysInside(folder));
  return { media: usable(media), notes: usable(notes) };
}

/** Written before the first rename, with every file the move will relocate. */
export function writeIntent(move: StoredMove): void {
  insert.run(
    move.playlistId,
    move.folder.from,
    move.folder.to,
    JSON.stringify(toRecord(move)),
    new Date().toISOString(),
  );
}

export function holdOf(move: StoredMove): FolderMoveHold {
  const row: Row = {
    playlist_id: move.playlistId,
    source: move.folder.from,
    target: move.folder.to,
    move: "",
    phase: "moving",
    error: null,
  };
  const intent: Intent = { kind: "readable", playlistId: move.playlistId, move, phase: "moving", error: null };
  return {
    playlistId: move.playlistId,
    title: findPlaylist(move.playlistId)?.title ?? move.playlistId,
    covers: coverOf(row, intent),
  };
}

export function readIntent(playlistId: string): Intent | null {
  const row = selectOne.get(playlistId) as Row | undefined;
  return row ? intentOf(row) : null;
}

/** Every move that did not finish, oldest first, without reading a manifest. */
export function pendingMoves(): PendingMove[] {
  return selectPending.all() as PendingMove[];
}

export function pendingMove(playlistId: string): PendingMove | null {
  return (selectPendingOne.get(playlistId) as PendingMove | undefined) ?? null;
}

/** Inside the transaction that rewrites the records, which the same proof allowed. */
export function markCommitted(playlistId: string, _proof: MovedProof | SettledProof): void {
  committed.run(playlistId);
}

export function markStopped(playlistId: string, cause: string): void {
  stopped.run(cause, playlistId);
}

export function clearIntent(
  playlistId: string,
  _proof: MovedProof | BackProof | SettledProof | UnmovedProof | ResolvedProof,
): void {
  remove.run(playlistId);
}
