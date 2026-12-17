import fs from "node:fs";
import { FAILURE_CAUSES, type FailureCause } from "../../shared/youtube.js";
import { transportWaitCause } from "../dependency-unavailable.js";
import { errorMessage } from "../errors.js";
import type { VideoRow } from "./store.js";
import { classifyYtdlpError, type YtdlpErrorClass } from "./ytdlp.js";

export type { FailureCause };

const DOWNLOAD_CAUSE: Partial<Record<YtdlpErrorClass, FailureCause>> = {
  rate_limited: "download_rate_limited",
  bot_check: "download_rate_limited",
  members_only: "download_restricted",
  format: "download_format",
  unavailable: "download_unavailable",
};

// First match wins. A translation's reason quotes the LLM's error, which can read like a backend that is away.
const TEXT_CAUSES: [FailureCause, RegExp][] = [
  ["translation_failed", /^Translation to .+ failed/i],
  ["backend_lost", /went away \d+ times while transcribing/i],
  ["no_transcript", /^No subtitle found beside/i],
  ["download_folder", /download folder is not inside the media folder/i],
  ["media_missing", /\bENOENT\b|no such file or directory/i],
  [
    "backend_unreachable",
    /fetch failed|\b(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)\b|socket hang up|other side closed/i,
  ],
  [
    "download_restricted",
    /confirm your age|age[- ]restricted|inappropriate for some users|available in your country|blocked it in your country/i,
  ],
];

const TRANSCRIPTION = /transcri|whisper|subtitle content|too large to upload/i;
const DOWNLOAD = /^ERROR:|yt-dlp|download timed out/i;

const isFailureCause = (value: string | null): value is FailureCause =>
  value !== null && (FAILURE_CAUSES as readonly string[]).includes(value);

/** The cause a failure reason's text shows; how rows that failed before causes were recorded are read. */
export function classifyFailureReason(reason: string | null): FailureCause {
  if (!reason) return "unknown";
  const known = TEXT_CAUSES.find(([, pattern]) => pattern.test(reason));
  if (known) return known[0];
  const download = DOWNLOAD_CAUSE[classifyYtdlpError(reason)];
  if (download) return download;
  if (TRANSCRIPTION.test(reason)) return "transcription_failed";
  if (DOWNLOAD.test(reason)) return "download_failed";
  return "unknown";
}

/** A failure in the download step: yt-dlp's message picks the kind, and anything it does not name is a failed download. */
export function downloadFailureCause(message: string): FailureCause {
  const cause = classifyFailureReason(message);
  return cause.startsWith("download_") ? cause : "download_failed";
}

/** A failure in the subtitle step. A media file gone since the download explains any message about it. */
export function subtitleFailureCause(error: unknown, mediaPath: string): FailureCause {
  if (!fs.existsSync(mediaPath)) return "media_missing";
  if (transportWaitCause(error)) return "backend_unreachable";
  return classifyFailureReason(errorMessage(error));
}

type FailureFields = Pick<VideoRow, "status" | "reason" | "attempts" | "media_path" | "failure_cause">;

/**
 * Why a failed video failed: the cause recorded with it, or the one its
 * reason shows. With no media and a message nothing here knows, it failed in
 * the download step. A queued or transcribing video that tries again on its
 * own keeps the cause of its last failure; every other video has none.
 */
export function videoFailure(row: FailureFields): FailureCause | null {
  const recorded = isFailureCause(row.failure_cause) ? row.failure_cause : null;
  if (row.status !== "failed")
    return recorded && row.attempts > 0 && (row.status === "queued" || row.status === "transcribing") ? recorded : null;
  if (recorded) return recorded;
  const cause = classifyFailureReason(row.reason);
  return cause === "unknown" && !row.media_path ? "download_failed" : cause;
}
