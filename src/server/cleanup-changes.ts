import fs from "node:fs";
import path from "node:path";
import { cleanupRecord, markCleanupRestored } from "./cleanup-records.js";
import { isSubtitleTranslating, type JobRow } from "./db.js";
import { editCueTexts, rewriteSubtitleFile } from "./corrections.js";
import { contentSha, transcriptMark, type TranscriptMark } from "./transcript-marks.js";
import { cuesOf, normalizeTimeToMs, parseSubtitle, type SubtitleCue } from "./translator/convert.js";
import {
  type CleanupChanges,
  type CleanupEdit,
  type CleanupLine,
  type CleanupRestoreRequest,
  isRestorable,
  parseTranscriptCleanup,
} from "../shared/transcript-cleanup.js";

/** What the cleanup of the job's transcript changed, each line judged against the file as it reads now. */
export function cleanupChanges(job: JobRow): CleanupChanges {
  const { changes } = inspect(job.srt_path);
  if (changes.status === "unrecorded" && writtenAgain(job)) return { status: "retranscribed" };
  return changes;
}

/** Whisper ends the record of the transcript it replaces, so the job's own note is what says there was a cleanup. */
function writtenAgain(job: JobRow): boolean {
  if (parseTranscriptCleanup(job.transcript_cleanup)?.status !== "cleaned") return false;
  if (!fs.existsSync(job.srt_path)) return false;
  return transcriptMark(contentSha(fs.readFileSync(job.srt_path))) === "transcribed";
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
  // Bytes Whisper wrote are not the cleaned transcript, whatever put them here.
  if (mark === "transcribed") return { changes: { status: "retranscribed" } };
  if (record.restoredAt) return { changes: { status: "restored", restoredAt: record.restoredAt } };
  const content = bytes.toString("utf8");
  const cues = cuesOf(parseSubtitle(content, path.extname(srtPath).slice(1).toLowerCase()));
  if (cues.length !== record.cues) return { changes: { status: "cues_changed" } };
  const lines = record.edits.map((edit) => lineNow(edit, cues[edit.index - 1]));
  const { revision, cleanedAt } = record;
  return { changes: { status: "cleaned", revision, cleanedAt, lines }, content, mark };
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
 * as long as it still reads what the cleanup wrote. `confirmed` names the
 * cleanup the confirm was read from and the cues it said would go back; a
 * restore of another cleanup or of other cues is refused. The restored bytes keep the transcript's
 * mark: cleaned, so no job cleans them again, or none when it was edited by
 * hand, so Transcribe again still warns about it and no job cleans it either.
 * The file is replaced in one rename, so a crash leaves the cleaned or the
 * restored transcript.
 */
export function restoreCleanup(srtPath: string, confirmed: CleanupRestoreRequest): CleanupRestoreOutcome {
  if (isSubtitleTranslating(srtPath)) return { status: "refused", refusal: "transcript_in_use" };
  const { changes, content, mark } = inspect(srtPath);
  if (changes.status !== "cleaned") return { status: "refused", refusal: "nothing_to_restore" };
  const lines = changes.lines.filter(isRestorable);
  if (!lines.length) return { status: "refused", refusal: "nothing_to_restore" };
  const expected = new Set(confirmed.lines);
  const sameLines = expected.size === lines.length && lines.every(({ index }) => expected.has(index));
  if (changes.revision !== confirmed.revision || !sameLines) {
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
  markCleanupRestored(srtPath);
  return { status: "restored", restored: lines.length, kept: changes.lines.length - lines.length };
}
