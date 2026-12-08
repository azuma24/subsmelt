import { z } from "zod";
import db from "../../db.js";
import type { StoredMove } from "./plan.js";

// The playlist has its own column, so a move whose record cannot be read still holds the right playlist.
db.exec(`
  CREATE TABLE IF NOT EXISTS youtube_folder_moves (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    playlist_id TEXT NOT NULL,
    move TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('moving', 'committed')),
    started_at TEXT NOT NULL,
    error TEXT
  )
`);

type Phase = "moving" | "committed";

export type Intent =
  | { kind: "readable"; playlistId: string; move: StoredMove; phase: Phase; error: string | null }
  | { kind: "unreadable"; playlistId: string; error: string };

const pair = z.object({ from: z.string(), to: z.string() });
const storedMove: z.ZodType<StoredMove> = z.object({
  playlistId: z.string(),
  mode: z.enum(["whole", "split"]),
  folder: pair,
  media: pair,
  notes: pair.nullable(),
  split: z.object({ media: z.boolean(), notes: z.boolean() }),
  videoIds: z.array(z.string()),
  steps: z.array(
    z.object({
      tree: z.enum(["media", "notes", "originals"]),
      kind: z.enum(["dir", "file"]),
      from: z.string(),
      to: z.string(),
    }),
  ),
});

const insert = db.prepare(
  "INSERT INTO youtube_folder_moves (id, playlist_id, move, phase, started_at) VALUES (1, ?, ?, 'moving', ?)",
);
const select = db.prepare("SELECT playlist_id, move, phase, error FROM youtube_folder_moves WHERE id = 1");
const selectPlaylist = db.prepare("SELECT playlist_id FROM youtube_folder_moves WHERE id = 1").pluck();
const remove = db.prepare("DELETE FROM youtube_folder_moves WHERE id = 1");
const committed = db.prepare("UPDATE youtube_folder_moves SET phase = 'committed' WHERE id = 1");
const stopped = db.prepare("UPDATE youtube_folder_moves SET error = ? WHERE id = 1");

export function writeIntent(move: StoredMove): void {
  insert.run(move.playlistId, JSON.stringify(move), new Date().toISOString());
}

function parseMove(text: string): StoredMove | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const parsed = storedMove.safeParse(value);
  return parsed.success ? parsed.data : "it is not a folder move this version of SubSmelt knows";
}

export function readIntent(): Intent | null {
  const row = select.get() as { playlist_id: string; move: string; phase: Phase; error: string | null } | undefined;
  if (!row) return null;
  const move = parseMove(row.move);
  if (typeof move === "string")
    return { kind: "unreadable", playlistId: row.playlist_id, error: `Its record cannot be read: ${move}` };
  return { kind: "readable", playlistId: row.playlist_id, move, phase: row.phase, error: row.error };
}

/** The playlist whose move did not finish, without reading the move itself. */
export function playlistWithPendingMove(): string | null {
  return (selectPlaylist.get() as string | undefined) ?? null;
}

export function markCommitted(): void {
  committed.run();
}

export function markStopped(cause: string): void {
  stopped.run(cause);
}

export function clearIntent(): void {
  remove.run();
}
