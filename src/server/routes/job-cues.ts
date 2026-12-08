import fs from "node:fs";
import path from "node:path";
import type { Express, Response } from "express";
import { getJob, getJobOutputOwner, type JobRow } from "../db.js";
import { errorMessage } from "../errors.js";
import { folderMoveHolding, heldMessage } from "../folder-move-lock.js";
import { jobReviewFlag, markReviewEdits } from "../review-flags.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import { cuesOf, parseSubtitle, type SubtitleCue } from "../translator/convert.js";
import { alignShorterTranslation } from "../translator/cues.js";
import { isSafeReplacement } from "../translator/review-pass.js";
import { applyCueEdits, type CueEdit, readSubtitleFileText, writeSubtitleFile } from "../translator/utils.js";
import { type CueEditRefusal, cueTextForEdit } from "../translator/cue-edits.js";
import { parsePositiveInteger } from "./validation.js";

export function refuseOutputInUse(res: Response, job: JobRow): boolean {
  const hold = folderMoveHolding(job.output_path);
  if (hold) {
    res.status(409).json({ error: heldMessage(hold), code: "folder_move_pending", playlistId: hold.playlistId });
    return true;
  }
  const owner = getJobOutputOwner(job.output_path);
  if (!owner || (owner.id === job.id && owner.status !== "translating")) return false;
  res.status(409).json({ error: "This output belongs to another job or is being translated", code: "output_in_use" });
  return true;
}

/** Why an edit is refused, after "Line N"; the code is `edit_` and the reason. */
const REFUSALS: Record<CueEditRefusal, string> = {
  blank_line: "has a blank line inside it, and most players end the cue there",
  timing_line: "has a line that players read as a timing line, which would start a new cue",
  vtt_arrow: "holds -->, which cannot appear in WebVTT text",
  breaks_cue: "would split its cue or add one when the file is read again",
};

/** An edit whose line must still read `expected` when it is written, as Apply's must. */
interface GuardedEdit extends CueEdit {
  expected?: string;
}

export function registerJobCueRoutes(app: Express): void {
  // Apply manual translated-line edits to the OUTPUT file and re-export. Body:
  // { edits: Array<{ index: number; text: string }> } where `index` is the
  // 1-based cue index from the preview rows. Source file is never touched.
  app.put("/api/jobs/:id/cues", (req, res) => {
    const job = getJob(parseInt(req.params.id, 10));
    if (!job) return res.status(404).json({ error: "Job not found" });
    const rawEdits = (req.body as { edits?: unknown })?.edits;
    if (!Array.isArray(rawEdits)) {
      return res.status(400).json({ error: "edits must be an array" });
    }
    // Malformed entries are dropped here; out-of-range indices are skipped (and counted) inside applyCueEdits.
    const ext = outputExt(job);
    const edits: CueEdit[] = [];
    for (const raw of rawEdits) {
      const candidate = raw as { index?: unknown; text?: unknown } | null;
      if (typeof candidate?.index !== "number" || !Number.isFinite(candidate.index)) continue;
      if (typeof candidate.text !== "string") continue;
      const index = Math.trunc(candidate.index);
      const check = cueTextForEdit(candidate.text, ext);
      if ("refusal" in check) {
        return res.status(400).json({
          error: `Line ${index} ${REFUSALS[check.refusal]}`,
          code: `edit_${check.refusal}`,
          line: index,
        });
      }
      edits.push({ index, text: check.text });
    }
    writeCueEdits(res, job, edits);
  });

  // Writes the suggestion the job's last review left on one line, as long as
  // the line still holds the text the review read.
  app.post("/api/jobs/:id/review-flags/:index/apply", (req, res) => {
    const job = getJob(parseInt(req.params.id, 10));
    const index = parsePositiveInteger(req.params.index);
    if (!job || index === null) return res.status(404).json({ error: "Job not found" });
    const flag = jobReviewFlag(job.id, index);
    if (flag?.suggestion === undefined) return res.status(404).json({ error: "This line has no suggestion to apply" });
    if (!isSafeReplacement(flag.translation, flag.suggestion, outputExt(job))) {
      return res.status(422).json({
        error: "This suggestion would change the line's breaks, tags or cues, so it is not applied",
        code: "review_suggestion_unsafe",
      });
    }
    writeCueEdits(res, job, [{ index, text: flag.suggestion, expected: flag.translation }]);
  });
}

function writeCueEdits(res: Response, job: JobRow, edits: readonly GuardedEdit[]): void {
  // Defense-in-depth: confirm the DB-stored output path is under MEDIA_DIR before we write to it.
  try {
    assertMediaPathAllowed(job.output_path, MEDIA_DIR);
  } catch (error) {
    res.status(400).json({ error: errorMessage(error) || "Invalid media path" });
    return;
  }
  if (refuseOutputInUse(res, job)) return;
  if (!fs.existsSync(job.output_path)) {
    res.status(404).json({ error: "Output file not found" });
    return;
  }

  try {
    const ext = outputExt(job);
    const content = readSubtitleFileText(job.output_path);
    const cues = cuesOf(parseSubtitle(content, ext));
    const position = outputPositions(job, { ext, cues });
    const outputEdits = edits.map((edit) => ({ ...edit, index: position(edit.index) }));
    const changed = outputEdits.some(
      (edit) =>
        edit.expected !== undefined && String(cues[edit.index - 1]?.data?.text ?? "").trim() !== edit.expected.trim(),
    );
    if (changed) {
      res.status(409).json({ error: "The line changed since the review", code: "review_line_changed" });
      return;
    }
    const { output, updated } = applyCueEdits(content, ext, outputEdits);
    writeSubtitleFile(job.output_path, output, MEDIA_DIR);
    markReviewEdits(
      job.id,
      edits.filter((_, i) => outputEdits[i].index > 0),
    );
    res.json({ ok: true, updated });
  } catch (error) {
    res.status(500).json({ error: `Failed to save edits: ${errorMessage(error) || String(error)}` });
  }
}

const outputExt = (job: JobRow) => path.extname(job.output_path).slice(1).toLowerCase();

/**
 * Where a preview row's cue sits in the output: the same place, unless the
 * finished output dropped cues the source has. 0 for a row with no cue there.
 */
function outputPositions(job: JobRow, target: { ext: string; cues: SubtitleCue[] }): (index: number) => number {
  const same = (index: number) => (index <= target.cues.length ? index : 0);
  if (job.status !== "done" || !fs.existsSync(job.srt_path)) return same;
  const sourcePath = assertMediaPathAllowed(job.srt_path, MEDIA_DIR);
  const srcExt = path.extname(job.srt_path).slice(1).toLowerCase();
  const source = { ext: srcExt, cues: cuesOf(parseSubtitle(readSubtitleFileText(sourcePath), srcExt)) };
  const rows = alignShorterTranslation(source, target);
  if (!rows) return same;
  const positions = new Map(rows.map((row, index) => [row + 1, index + 1]));
  return (index) => positions.get(index) ?? 0;
}
