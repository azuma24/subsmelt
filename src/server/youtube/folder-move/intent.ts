import { z } from "zod";
import db from "../../db.js";
import type { BackProof, MovedProof } from "./classify.js";
import type { ResolvedProof } from "./forget.js";
import { TREES, type ManifestEntry } from "./manifest.js";
import { treeOf, type StoredMove } from "./plan.js";

// The playlist and both folders have their own columns, so a move whose record cannot be read still
// holds the right playlist and still keeps new follows out of its folders.
db.exec(`
  CREATE TABLE IF NOT EXISTS youtube_folder_moves (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    playlist_id TEXT NOT NULL,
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

const RECORD_VERSION = 3;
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

function fromRecord({ version: _version, files, ...rest }: StoredRecord): StoredMove | string {
  const move: StoredMove = { ...rest, entries: [] };
  for (const tree of TREES) {
    const { folders } = treeOf(move, tree);
    if (!folders && files[tree].length > 0) return `it lists ${tree} files without a folder for them`;
    for (const [name, size, mtimeMs] of files[tree]) {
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

const insert = db.prepare(
  `INSERT INTO youtube_folder_moves (id, playlist_id, source, target, move, phase, started_at)
   VALUES (1, ?, ?, ?, ?, 'moving', ?)`,
);
const select = db.prepare("SELECT playlist_id, move, phase, error FROM youtube_folder_moves WHERE id = 1");
const selectPending = db.prepare(
  "SELECT playlist_id AS playlistId, source, target, phase, error FROM youtube_folder_moves WHERE id = 1",
);
const remove = db.prepare("DELETE FROM youtube_folder_moves WHERE id = 1");
const committed = db.prepare("UPDATE youtube_folder_moves SET phase = 'committed' WHERE id = 1");
const stopped = db.prepare("UPDATE youtube_folder_moves SET error = ? WHERE id = 1");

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

function parseMove(text: string): StoredMove | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const parsed = record.safeParse(value);
  return parsed.success ? fromRecord(parsed.data) : "it is not a folder move this version of SubSmelt knows";
}

export function readIntent(): Intent | null {
  const row = select.get() as { playlist_id: string; move: string; phase: Phase; error: string | null } | undefined;
  if (!row) return null;
  const move = parseMove(row.move);
  if (typeof move === "string")
    return { kind: "unreadable", playlistId: row.playlist_id, error: `Its record cannot be read: ${move}` };
  return { kind: "readable", playlistId: row.playlist_id, move, phase: row.phase, error: row.error };
}

/** The move that did not finish, without reading its manifest. */
export function pendingMove(): PendingMove | null {
  return (selectPending.get() as PendingMove | undefined) ?? null;
}

export function playlistWithPendingMove(): string | null {
  return pendingMove()?.playlistId ?? null;
}

/** Inside the transaction that rewrites the records, which the same proof allowed. */
export function markCommitted(_proof: MovedProof): void {
  committed.run();
}

export function markStopped(cause: string): void {
  stopped.run(cause);
}

/** The record goes only with a proof read from the disk: every file moved, every file back, or every record resolving. */
export function clearIntent(_proof: MovedProof | BackProof | ResolvedProof): void {
  remove.run();
}
