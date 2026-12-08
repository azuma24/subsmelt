export const TRANSCRIPT_CLEANUP_SKIPS = ["not_transcript", "already_cleaned", "not_saved", "no_answer"] as const;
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
