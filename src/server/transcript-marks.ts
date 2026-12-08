import { createHash } from "node:crypto";
import fs from "node:fs";
import db from "./db.js";

// Keyed by content, not path: a YouTube transcript is moved after Whisper writes
// it, and a same-language task copies it. "cleaned" covers the bytes the cleanup
// read as well as those it wrote, so a resumed job keeps the bytes its work key names.
db.exec(`
  CREATE TABLE IF NOT EXISTS transcript_marks (
    sha256 TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('transcribed', 'cleaned')),
    marked_at TEXT NOT NULL DEFAULT (datetime('now'))
  ) WITHOUT ROWID
`);

export type TranscriptMark = "transcribed" | "cleaned";

export function contentSha(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Records the file's current bytes as a transcript Whisper wrote. Bytes already cleaned stay cleaned. */
export function markTranscribed(filePath: string): void {
  const sha = contentSha(fs.readFileSync(filePath));
  db.prepare("INSERT OR IGNORE INTO transcript_marks (sha256, state) VALUES (?, 'transcribed')").run(sha);
}

export function transcriptMark(sha: string): TranscriptMark | null {
  const row = db.prepare("SELECT state FROM transcript_marks WHERE sha256 = ?").get(sha) as
    | { state: TranscriptMark }
    | undefined;
  return row?.state ?? null;
}

export function markCleaned(shas: readonly string[]): void {
  const mark = db.prepare(
    "INSERT INTO transcript_marks (sha256, state) VALUES (?, 'cleaned') ON CONFLICT (sha256) DO UPDATE SET state = 'cleaned'",
  );
  db.transaction(() => {
    for (const sha of shas) mark.run(sha);
  })();
}

export function carryTranscriptMark(fromSha: string, toSha: string): void {
  const mark = transcriptMark(fromSha);
  if (!mark) return;
  db.prepare("INSERT OR IGNORE INTO transcript_marks (sha256, state) VALUES (?, ?)").run(toSha, mark);
}
