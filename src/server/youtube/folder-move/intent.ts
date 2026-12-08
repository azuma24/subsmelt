import path from "node:path";
import { z } from "zod";
import { correctionOriginalsRoot } from "../../corrections.js";
import db from "../../db.js";
import { setRecordedHolds, type FolderMoveHold } from "../../folder-move-lock.js";
import { MEDIA_DIR } from "../../scanner.js";
import { folderKey, folderWithin } from "../../../shared/youtube-folders.js";
import { playlistFolder } from "../playlist-folder.js";
import { findPlaylist } from "../playlists.js";
import type { BackProof, MovedProof, SettledProof, UnmovedProof } from "./classify.js";
import type { ResolvedProof } from "./forget.js";
import { TREES, type ManifestEntry } from "./manifest.js";
import { treeOf, type StoredMove } from "./move.js";

// One record per playlist. The playlist and both folders have their own columns, so a move whose record
// cannot be read still holds the right playlist and still keeps other moves and follows out of its folders.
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
  | { kind: "unreadable"; playlistId: string; error: string };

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

/** A path that stays below the root it is joined to: relative, with no empty, "." or ".." part and no NUL. */
export const staysInside = (rel: string): boolean =>
  !rel.includes("\0") &&
  !path.posix.isAbsolute(rel) &&
  !path.win32.isAbsolute(rel) &&
  rel.split("/").every((part) => part !== "" && part !== "." && part !== "..");

function fromRecord({ version: _version, files, ...rest }: StoredRecord): StoredMove | string {
  const move: StoredMove = { ...rest, entries: [] };
  const folders = [move.folder, move.media, ...(move.notes ? [move.notes] : [])].flatMap(({ from, to }) => [from, to]);
  const outside = folders.find((folder) => !staysInside(folder));
  if (outside !== undefined) return `it names a folder outside the download and notes folders: ${outside}`;
  for (const tree of TREES) {
    const { folders } = treeOf(move, tree);
    if (!folders && files[tree].length > 0) return `it lists ${tree} files without a folder for them`;
    for (const [name, size, mtimeMs] of files[tree]) {
      if (!staysInside(name)) return `it lists a file outside its folder: ${name}`;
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

function parseMove(text: string, playlistId: string): StoredMove | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const version = (value as { version?: unknown } | null)?.version;
  if (version !== RECORD_VERSION)
    return `it was written by another version of SubSmelt (record version ${JSON.stringify(version) ?? "none"}; this one reads version ${RECORD_VERSION})`;
  const parsed = record.safeParse(value);
  if (!parsed.success) return "it is not a folder move this version of SubSmelt knows";
  if (parsed.data.playlistId !== playlistId) return "it names another playlist than the one it is filed under";
  return fromRecord(parsed.data);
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
  const move = parseMove(row.move, row.playlist_id);
  if (typeof move === "string")
    return { kind: "unreadable", playlistId: row.playlist_id, error: `Its record cannot be read: ${move}` };
  return { kind: "readable", playlistId: row.playlist_id, move, phase: row.phase, error: row.error };
}

const pathKeyOf = (file: string) => folderKey(path.resolve(file).split(path.sep).join("/"));

/** Covers the files of a move in the media folder and the correction backups; its notes are held by playlist. */
function coverOf(row: Row, intent: Intent): FolderMoveHold["covers"] {
  const move = intent.kind === "readable" ? intent.move : null;
  const rel = (folder: string) => playlistFolder({ folder })?.rel ?? null;
  const from = move ? move.media.from : rel(row.source);
  const to = move ? move.media.to : rel(row.target);
  const ends = [MEDIA_DIR, correctionOriginalsRoot()].map((root) => ({
    from: from === null ? null : pathKeyOf(path.join(root, from)),
    to: to === null ? null : pathKeyOf(path.join(root, to)),
  }));
  // By the key of the name, as the folders are: a writer may spell a file's name in another case.
  const ownIds = new Set(move?.videoIds.map(folderKey));
  const own = (name: string) => [...name.matchAll(/\[([^[\]]+)\]\./g)].some((match) => ownIds.has(match[1]!));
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
  "SELECT playlist_id || char(10) || started_at || char(10) || length(move) FROM youtube_folder_moves ORDER BY playlist_id",
);
let held: { stamp: string; holds: readonly FolderMoveHold[] } = { stamp: "", holds: [] };

/**
 * One hold for each record, read from the table each time it is asked: the holds are the records. A
 * record's manifest is parsed again only when the records are not the ones the last answer was built from.
 */
function recordedHolds(): readonly FolderMoveHold[] {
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
setRecordedHolds(recordedHolds);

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

/** The hold of a move that has the lock and no record yet. */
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

/**
 * The record goes only with a proof read from the disk: every file moved, every file back, nothing left
 * at an old path, nothing at a new one, or, for a record that cannot be read, every row naming a file.
 */
export function clearIntent(
  playlistId: string,
  _proof: MovedProof | BackProof | SettledProof | UnmovedProof | ResolvedProof,
): void {
  remove.run(playlistId);
}
