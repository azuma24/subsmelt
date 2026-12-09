export const TRANSCRIPT_CLEANUP_SKIPS = [
  "not_transcript",
  "already_cleaned",
  "restored",
  "not_saved",
  "no_answer",
] as const;
export type TranscriptCleanupSkip = (typeof TRANSCRIPT_CLEANUP_SKIPS)[number];

export type TranscriptCleanup =
  | { status: "cleaned"; lines: number }
  | { status: "skipped"; reason: TranscriptCleanupSkip };

export function parseTranscriptCleanup(raw: string | null | undefined): TranscriptCleanup | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Record<string, unknown>>;
    if (value.status === "cleaned" && typeof value.lines === "number") return { status: "cleaned", lines: value.lines };
    const reason = TRANSCRIPT_CLEANUP_SKIPS.find((skip) => skip === value.reason);
    if (value.status === "skipped" && reason) return { status: "skipped", reason };
  } catch {}
  return null;
}

/** A cue the cleanup rewrote, numbered from 1 as the preview numbers cues. */
export interface CleanupEdit {
  index: number;
  before: string;
  after: string;
}

/** A cue the cleanup rewrote, with its times and its text in the transcript now. */
export interface CleanupLine extends CleanupEdit {
  start: number;
  end: number;
  now: string;
}

/** What the cleanup of a transcript changed, judged against the file as it is now. */
export type CleanupChanges =
  | { status: "unrecorded" }
  | { status: "missing" }
  | { status: "retranscribed" }
  | { status: "cues_changed" }
  | { status: "restored"; restoredAt: string }
  | { status: "cleaned"; revision: string; cleanedAt: string; lines: CleanupLine[] };

/** Restore puts a line back only while it still reads what the cleanup wrote. */
export const isRestorable = (line: CleanupLine): boolean => line.now === line.after;

export interface CleanupRestoreRequest {
  /** The `revision` of the list the confirm was read from; the server refuses when the transcript was cleaned again since. */
  revision: string;
  /** The cues the confirm said would go back; the server refuses when they are no longer the ones it would restore. */
  lines: number[];
}

export interface CleanupRestoreResult {
  ok: true;
  restored: number;
  kept: number;
}
