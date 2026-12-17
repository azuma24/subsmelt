import { createHash } from "node:crypto";
import fs from "node:fs";
import db from "./db.js";
import type { CleanupProgress } from "./translator/transcript-cleanup.js";

// Keyed by content, not path: a YouTube transcript is moved after Whisper writes
// it, and a same-language task copies it. "cleaned" covers the bytes the cleanup
// read as well as those it wrote, so a resumed job keeps the bytes its work key names.
db.exec(`
  CREATE TABLE IF NOT EXISTS transcript_marks (
    sha256 TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('transcribed', 'cleaned')),
    marked_at TEXT NOT NULL DEFAULT (datetime('now'))
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS transcript_cleanup_progress (
    sha256 TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    progress TEXT NOT NULL,
    saved_at TEXT NOT NULL DEFAULT (datetime('now'))
  ) WITHOUT ROWID;
  DELETE FROM transcript_cleanup_progress WHERE saved_at < datetime('now', '-30 days')
`);

export type TranscriptMark = "transcribed" | "cleaned";

export function contentSha(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Records the file's current bytes as a transcript Whisper wrote. Bytes cleaned
 * before become a transcript to clean again: the file holds raw Whisper output now.
 */
export function markTranscribed(filePath: string): void {
  markTranscript(contentSha(fs.readFileSync(filePath)), "transcribed");
}

export function markTranscript(sha: string, state: TranscriptMark): void {
  db.prepare("DELETE FROM transcript_cleanup_progress WHERE sha256 = ?").run(sha);
  db.prepare(
    "INSERT INTO transcript_marks (sha256, state) VALUES (?, ?) ON CONFLICT (sha256) DO UPDATE SET state = excluded.state, marked_at = datetime('now')",
  ).run(sha, state);
}

/** One unfinished cleanup per transcript. A new recording or a completed cleanup clears it. */
export function cleanupProgress(sha: string, fingerprint: string) {
  const raw = db
    .prepare("SELECT progress FROM transcript_cleanup_progress WHERE sha256 = ? AND fingerprint = ?")
    .pluck()
    .get(sha, fingerprint);
  return {
    saved: typeof raw === "string" ? (JSON.parse(raw) as CleanupProgress) : undefined,
    save(progress: CleanupProgress) {
      db.prepare(
        "INSERT OR REPLACE INTO transcript_cleanup_progress (sha256, fingerprint, progress) VALUES (?, ?, ?)",
      ).run(sha, fingerprint, JSON.stringify(progress));
    },
  };
}

export function transcriptMark(sha: string): TranscriptMark | null {
  const row = db.prepare("SELECT state FROM transcript_marks WHERE sha256 = ?").get(sha) as
    | { state: TranscriptMark }
    | undefined;
  return row?.state ?? null;
}

export function carryTranscriptMark(fromSha: string, toSha: string): void {
  const mark = transcriptMark(fromSha);
  if (!mark) return;
  db.prepare("INSERT OR IGNORE INTO transcript_marks (sha256, state) VALUES (?, ?)").run(toSha, mark);
}
