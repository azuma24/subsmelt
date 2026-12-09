import db from "./db.js";
import { caseKey } from "./media-paths.js";
import { contentSha } from "./transcript-marks.js";
import type { CleanupEdit } from "../shared/transcript-cleanup.js";

// Keyed by the transcript's path, not its content: a hand edit or a Corrections
// rule changes the bytes, and the record must still say what the cleanup wrote.
// The path names one transcript only until another is written there, so every
// writer of a new transcript calls forgetCleanup first, and every cleanup that
// saves replaces the record.
db.exec(`
  CREATE TABLE IF NOT EXISTS transcript_cleanups (
    srt_path TEXT PRIMARY KEY,
    cues INTEGER NOT NULL,
    edits TEXT NOT NULL,
    cleaned_at TEXT NOT NULL DEFAULT (datetime('now')),
    restored_at TEXT
  )
`);

export interface CleanupRecord {
  /** Names this cleanup and what it changed: another cleanup of the same path has another. */
  revision: string;
  /** How many cues the transcript had when it was cleaned. */
  cues: number;
  edits: CleanupEdit[];
  cleanedAt: string;
  restoredAt: string | null;
}

export function recordCleanup(srtPath: string, cues: number, edits: readonly CleanupEdit[]): void {
  db.prepare(
    `INSERT INTO transcript_cleanups (srt_path, cues, edits) VALUES (?, ?, ?)
     ON CONFLICT (srt_path) DO UPDATE SET cues = excluded.cues, edits = excluded.edits,
       cleaned_at = datetime('now'), restored_at = NULL`,
  ).run(srtPath, cues, JSON.stringify(edits));
}

/**
 * Ends the record of the transcript at `srtPath`. Called before a new transcript
 * is written there and when the old one is removed, so a crash in between leaves
 * a transcript without a record, never a record of another transcript. A name
 * that differs only in case is the same file on some filesystems, so it goes too.
 */
export function forgetCleanup(srtPath: string): void {
  const key = caseKey(srtPath);
  const recorded = db.prepare("SELECT srt_path FROM transcript_cleanups").all() as Array<{ srt_path: string }>;
  const forget = db.prepare("DELETE FROM transcript_cleanups WHERE srt_path = ?");
  for (const { srt_path } of recorded) if (caseKey(srt_path) === key) forget.run(srt_path);
}

/**
 * Carries each record to the path a folder move gave its transcript. A path the move
 * did not take answers null and stays; calling it again changes nothing more.
 */
export function moveCleanupRecords(moved: (file: string) => string | null): number {
  const recorded = db.prepare("SELECT srt_path FROM transcript_cleanups").all() as Array<{ srt_path: string }>;
  const rename = db.prepare("UPDATE OR REPLACE transcript_cleanups SET srt_path = ? WHERE srt_path = ?");
  let changed = 0;
  for (const { srt_path } of recorded) {
    const target = moved(srt_path);
    if (target === null || target === srt_path) continue;
    rename.run(target, srt_path);
    changed += 1;
  }
  return changed;
}

export function cleanupRecord(srtPath: string): CleanupRecord | null {
  const row = db
    .prepare("SELECT cues, edits, cleaned_at, restored_at FROM transcript_cleanups WHERE srt_path = ?")
    .get(srtPath) as { cues: number; edits: string; cleaned_at: string; restored_at: string | null } | undefined;
  if (!row) return null;
  return {
    revision: contentSha(Buffer.from(JSON.stringify([row.cleaned_at, row.cues, row.edits]))),
    cues: row.cues,
    edits: JSON.parse(row.edits),
    cleanedAt: row.cleaned_at,
    restoredAt: row.restored_at,
  };
}

export function cleanupRestored(srtPath: string): boolean {
  return Boolean(cleanupRecord(srtPath)?.restoredAt);
}

export function markCleanupRestored(srtPath: string): void {
  db.prepare("UPDATE transcript_cleanups SET restored_at = datetime('now') WHERE srt_path = ?").run(srtPath);
}
