import fs from "node:fs";
import path from "node:path";
import db, { isSubtitleTranslating } from "./db.js";
import { editCueTexts, rewriteSubtitleFile } from "./corrections.js";
import { contentSha, transcriptMark, type TranscriptMark } from "./transcript-marks.js";
import { cuesOf, normalizeTimeToMs, parseSubtitle, type SubtitleCue } from "./translator/convert.js";
import { type CleanupChanges, type CleanupEdit, type CleanupLine, isRestorable } from "../shared/transcript-cleanup.js";

// Keyed by the transcript's path, not its content: a hand edit or a Corrections
// rule changes the bytes, and the record must still say what the cleanup wrote.
// Every cleanup that saves replaces the record, so it describes the latest one.
db.exec(`
  CREATE TABLE IF NOT EXISTS transcript_cleanups (
    srt_path TEXT PRIMARY KEY,
    cues INTEGER NOT NULL,
    edits TEXT NOT NULL,
    cleaned_at TEXT NOT NULL DEFAULT (datetime('now')),
    restored_at TEXT
  )
`);

interface CleanupRecord {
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

export function cleanupRestored(srtPath: string): boolean {
  return Boolean(cleanupRecord(srtPath)?.restoredAt);
}

function cleanupRecord(srtPath: string): CleanupRecord | null {
  const row = db
    .prepare("SELECT cues, edits, cleaned_at, restored_at FROM transcript_cleanups WHERE srt_path = ?")
    .get(srtPath) as { cues: number; edits: string; cleaned_at: string; restored_at: string | null } | undefined;
  if (!row) return null;
  return { cues: row.cues, edits: JSON.parse(row.edits), cleanedAt: row.cleaned_at, restoredAt: row.restored_at };
}

/** What the last cleanup of `srtPath` changed, each line judged against the file as it reads now. */
export function cleanupChanges(srtPath: string): CleanupChanges {
  return inspect(srtPath).changes;
}

interface Inspection {
  changes: CleanupChanges;
  content?: string;
  /** The transcript's mark now: cleaned, or none once it was edited by hand. */
  mark?: TranscriptMark | null;
}

function inspect(srtPath: string): Inspection {
  const record = cleanupRecord(srtPath);
  if (!record) return { changes: { status: "unrecorded" } };
  if (!fs.existsSync(srtPath)) return { changes: { status: "missing" } };
  const bytes = fs.readFileSync(srtPath);
  const mark = transcriptMark(contentSha(bytes));
  // Whisper marks what it writes, and a cleanup of that would have replaced the record.
  if (mark === "transcribed") return { changes: { status: "retranscribed" } };
  if (record.restoredAt) return { changes: { status: "restored", restoredAt: record.restoredAt } };
  const content = bytes.toString("utf8");
  const cues = cuesOf(parseSubtitle(content, path.extname(srtPath).slice(1).toLowerCase()));
  if (cues.length !== record.cues) return { changes: { status: "cues_changed" } };
  const lines = record.edits.map((edit) => lineNow(edit, cues[edit.index - 1]));
  return { changes: { status: "cleaned", cleanedAt: record.cleanedAt, lines }, content, mark };
}

function lineNow(edit: CleanupEdit, cue: SubtitleCue): CleanupLine {
  return {
    ...edit,
    start: normalizeTimeToMs(cue.data?.start),
    end: normalizeTimeToMs(cue.data?.end),
    now: String(cue.data?.text ?? ""),
  };
}

export type CleanupRestoreRefusal = "transcript_in_use" | "nothing_to_restore" | "cleanup_changed";

export type CleanupRestoreOutcome =
  | { status: "restored"; restored: number; kept: number }
  | { status: "refused"; refusal: CleanupRestoreRefusal }
  | { status: "failed"; error: string };

/**
 * Puts each line the cleanup changed back to its text before the cleanup,
 * as long as it still reads what the cleanup wrote. `promised` names the cues
 * the confirm said would go back. The restored bytes keep the transcript's
 * mark: cleaned, so no job cleans them again, or none when it was edited by
 * hand, so Transcribe again still warns about it and no job cleans it either.
 * The file is replaced in one rename, so a crash leaves the cleaned or the
 * restored transcript.
 */
export function restoreCleanup(srtPath: string, promised: readonly number[]): CleanupRestoreOutcome {
  if (isSubtitleTranslating(srtPath)) return { status: "refused", refusal: "transcript_in_use" };
  const { changes, content, mark } = inspect(srtPath);
  if (changes.status !== "cleaned") return { status: "refused", refusal: "nothing_to_restore" };
  const lines = changes.lines.filter(isRestorable);
  if (!lines.length) return { status: "refused", refusal: "nothing_to_restore" };
  const expected = new Set(promised);
  if (expected.size !== lines.length || !lines.every(({ index }) => expected.has(index))) {
    return { status: "refused", refusal: "cleanup_changed" };
  }
  const edits = lines.map(({ index, before }) => ({ index, text: before }));
  const saved = rewriteSubtitleFile(
    srtPath,
    (now, ext) => {
      if (now !== content) throw new Error("the transcript changed while it was being restored");
      return editCueTexts(now, ext, edits);
    },
    mark ?? undefined,
  );
  if (saved.error) return { status: "failed", error: saved.error };
  db.prepare("UPDATE transcript_cleanups SET restored_at = datetime('now') WHERE srt_path = ?").run(srtPath);
  return { status: "restored", restored: lines.length, kept: changes.lines.length - lines.length };
}
