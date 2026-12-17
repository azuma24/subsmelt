import fs from "node:fs";
import path from "node:path";
import type { JobRow } from "./db.js";
import { recountQuality } from "./quality-tally.js";
import { MEDIA_DIR } from "./scanner.js";
import { assertMediaPathAllowed } from "./transcription-client.js";
import { cuesOf, parseSubtitle, type SubtitleCue } from "./translator/convert.js";
import { alignShorterTranslation } from "./translator/cues.js";
import { applyCueEdits, type CueEdit, readSubtitleFileText, writeSubtitleFile } from "./translator/utils.js";

type OutputJob = Pick<JobRow, "id" | "task_id" | "srt_path" | "output_path">;

/** Every change to a finished output is written here, so its quality count follows the file. */
export function writeFinishedOutput(job: OutputJob, content: string): void {
  writeSubtitleFile(job.output_path, content, MEDIA_DIR);
  recountQuality(job, { content });
}

/** An edit of a preview row's line; with `expected`, written only while the line still reads that. */
export interface RowEdit extends CueEdit {
  expected?: string;
}

/** A translation on disk, read row by row against its source, as the preview shows it. */
export interface FinishedOutput {
  ext: string;
  content: string;
  cues: SubtitleCue[];
  /** The exact source used for alignment when available. */
  source?: { ext: string; cues: SubtitleCue[] };
  /** Where a preview row's cue sits in the output: the same place, unless the output dropped cues the source has. 0 for a row with no cue there. */
  position(row: number): number;
}

const extOf = (file: string) => path.extname(file).slice(1).toLowerCase();

/** Reads the job's output; `aligned` matches its cues to the source's rows, as a finished job's preview does. */
export function readFinishedOutput(job: Pick<JobRow, "srt_path" | "output_path">, aligned: boolean): FinishedOutput {
  const ext = extOf(job.output_path);
  const content = readSubtitleFileText(assertMediaPathAllowed(job.output_path, MEDIA_DIR));
  const cues = cuesOf(parseSubtitle(content, ext));
  const same = (row: number) => (row <= cues.length ? row : 0);
  if (!aligned || !fs.existsSync(job.srt_path)) return { ext, content, cues, position: same };
  const sourcePath = assertMediaPathAllowed(job.srt_path, MEDIA_DIR);
  const sourceExt = extOf(job.srt_path);
  const source = { ext: sourceExt, cues: cuesOf(parseSubtitle(readSubtitleFileText(sourcePath), sourceExt)) };
  const rows = alignShorterTranslation(source, { ext, cues });
  if (!rows) return { ext, content, cues, source, position: same };
  const positions = new Map(rows.map((row, index) => [row + 1, index + 1]));
  return { ext, content, cues, source, position: (row) => positions.get(row) ?? 0 };
}

/** The text of a preview row's line in the output, "" where it has none. */
export function rowText(output: FinishedOutput, row: number): string {
  const position = output.position(row);
  return position > 0 ? String(output.cues[position - 1]?.data?.text ?? "") : "";
}

export interface OutputEditResult {
  /** Cues the write changed. */
  updated: number;
  /** The edits written, by preview row. */
  written: RowEdit[];
  /** The edits left out because their line no longer reads `expected`. */
  changed: RowEdit[];
}

/** Write synchronously after readFinishedOutput, keeping only edits whose lines still read what they expect. */
export function writeOutputEdits(job: OutputJob, edits: readonly RowEdit[], output: FinishedOutput): OutputEditResult {
  const reads = (edit: RowEdit) =>
    edit.expected === undefined || rowText(output, edit.index).trim() === edit.expected.trim();
  const kept = edits.filter(reads);
  const changed = edits.filter((edit) => !reads(edit));
  const written = kept.filter((edit) => output.position(edit.index) > 0);
  if (kept.length === 0) return { updated: 0, written: [], changed };
  const outputEdits = kept.map((edit) => ({ index: output.position(edit.index), text: edit.text }));
  const { output: next, updated } = applyCueEdits(output.content, output.ext, outputEdits);
  writeFinishedOutput(job, next);
  return { updated, written, changed };
}
