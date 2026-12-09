import fs from "node:fs";
import { caseKey } from "../media-paths.js";
import { contentSha, transcriptMark } from "../transcript-marks.js";
import { transcriptionHistory } from "../transcription-history.js";
import type { TranscriptionHistoryEntry } from "../../shared/transcription.js";

const WRITE_SLACK_MS = 2000;

/** What SubSmelt knows about a subtitle: a transcript it wrote, one it wrote that was changed since, or not its own. */
export type TranscriptState = "unedited" | "edited" | "not-ours";

export function fileStamp(file: string): string | null {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat ? `${stat.size}:${stat.mtimeMs}` : null;
}

const mtimeOf = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;

export function modifiedAfter(file: string, writtenAt: number): boolean {
  const mtime = mtimeOf(file);
  return mtime !== undefined && mtime > writtenAt + WRITE_SLACK_MS;
}

export function writtenSince(file: string, since: number): boolean {
  const mtime = mtimeOf(file);
  return mtime !== undefined && mtime >= since;
}

function hasTranscriptMark(file: string): boolean {
  try {
    return transcriptMark(contentSha(fs.readFileSync(file))) !== null;
  } catch {
    return false;
  }
}

function runThatWrote(file: string): TranscriptionHistoryEntry | undefined {
  const key = caseKey(file);
  return transcriptionHistory
    .listRecent(Number.POSITIVE_INFINITY)
    .find((entry) => entry.status === "succeeded" && entry.finishedAt && caseKey(entry.outputPath) === key);
}

function stateByHistory(file: string): TranscriptState {
  const run = runThatWrote(file);
  const mtime = mtimeOf(file);
  if (!run?.finishedAt || mtime === undefined || mtime < Date.parse(run.startedAt) - WRITE_SLACK_MS) return "not-ours";
  return mtime > Date.parse(run.finishedAt) + WRITE_SLACK_MS ? "edited" : "unedited";
}

export function transcriptState(file: string): TranscriptState {
  return hasTranscriptMark(file) ? "unedited" : stateByHistory(file);
}
