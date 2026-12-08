/** Why a job's transcript cleanup changed nothing on disk. */
export const TRANSCRIPT_CLEANUP_SKIPS = ["not_transcript", "already_cleaned", "not_saved"] as const;
export type TranscriptCleanupSkip = (typeof TRANSCRIPT_CLEANUP_SKIPS)[number];

/** What a job's transcript cleanup did, kept on its row as JSON for the job details. */
export type TranscriptCleanup =
  | { status: "cleaned"; lines: number; failedBatches: number }
  | { status: "skipped"; reason: TranscriptCleanupSkip };

export function parseTranscriptCleanup(raw: string | null | undefined): TranscriptCleanup | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Record<string, unknown>>;
    if (value.status === "cleaned" && typeof value.lines === "number") {
      return { status: "cleaned", lines: value.lines, failedBatches: Number(value.failedBatches) || 0 };
    }
    const reason = TRANSCRIPT_CLEANUP_SKIPS.find((skip) => skip === value.reason);
    if (value.status === "skipped" && reason) return { status: "skipped", reason };
  } catch {
    // An unreadable value shows nothing.
  }
  return null;
}
