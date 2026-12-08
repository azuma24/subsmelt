import db from "../../db.js";
import type { StoredMove } from "./plan.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS youtube_folder_moves (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    move TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('moving', 'committed')),
    started_at TEXT NOT NULL,
    error TEXT
  )
`);

export interface Intent {
  move: StoredMove;
  phase: "moving" | "committed";
  error: string | null;
}

const insert = db.prepare("INSERT INTO youtube_folder_moves (id, move, phase, started_at) VALUES (1, ?, 'moving', ?)");
const select = db.prepare("SELECT move, phase, error FROM youtube_folder_moves WHERE id = 1");
const remove = db.prepare("DELETE FROM youtube_folder_moves WHERE id = 1");
const committed = db.prepare("UPDATE youtube_folder_moves SET phase = 'committed' WHERE id = 1");
const stopped = db.prepare("UPDATE youtube_folder_moves SET error = ? WHERE id = 1");

export function writeIntent(move: StoredMove): void {
  insert.run(JSON.stringify(move), new Date().toISOString());
}

export function readIntent(): Intent | null {
  const row = select.get() as { move: string; phase: Intent["phase"]; error: string | null } | undefined;
  return row ? { move: JSON.parse(row.move) as StoredMove, phase: row.phase, error: row.error } : null;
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
