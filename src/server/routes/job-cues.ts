import fs from "node:fs";
import path from "node:path";
import type { Express, Response } from "express";
import { getJob, getJobOutputOwner, type JobRow } from "../db.js";
import { errorMessage } from "../errors.js";
import { type OutputEditResult, readFinishedOutput, type RowEdit, writeOutputEdits } from "../finished-output.js";
import { folderMoveHolding, heldMessage } from "../folder-move-lock.js";
import { markReviewEdits } from "../review-flags.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import { type CueEditRefusal, cueTextForEdit } from "../translator/cue-edits.js";
import type { CueEdit } from "../translator/utils.js";

/** Another job owns the output, a worker holds this job, or its folder is being moved: a write now could be lost or overwritten. */
export function outputInUse(job: Pick<JobRow, "id" | "output_path">): boolean {
  if (folderMoveHolding(job.output_path)) return true;
  const owner = getJobOutputOwner(job.output_path);
  return Boolean(owner && (owner.id !== job.id || owner.status === "translating"));
}

export const OUTPUT_IN_USE = "This output belongs to another job or is being translated";

export function refuseOutputInUse(res: Response, job: JobRow): boolean {
  const hold = folderMoveHolding(job.output_path);
  if (hold) {
    res.status(409).json({ error: heldMessage(hold), code: "folder_move_pending", playlistId: hold.playlistId });
    return true;
  }
  if (!outputInUse(job)) return false;
  res.status(409).json({ error: OUTPUT_IN_USE, code: "output_in_use" });
  return true;
}

/** Why an edit is refused, after "Line N"; the code is `edit_` and the reason. */
const REFUSALS: Record<CueEditRefusal, string> = {
  blank_line: "has a blank line inside it, and most players end the cue there",
  timing_line: "has a line that players read as a timing line, which would start a new cue",
  vtt_arrow: "holds -->, which cannot appear in WebVTT text",
  breaks_cue: "would split its cue or add one when the file is read again",
};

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
    const result = writeJobEdits(res, job, edits);
    if (result) res.json({ ok: true, updated: result.updated });
  });
}

/** Checks the job may write its output now, then writes the edits; undefined once it has answered with a refusal. */
export function writeJobEdits(res: Response, job: JobRow, edits: readonly RowEdit[]): OutputEditResult | undefined {
  // Defense-in-depth: confirm the DB-stored output path is under MEDIA_DIR before we write to it.
  try {
    assertMediaPathAllowed(job.output_path, MEDIA_DIR);
  } catch (error) {
    res.status(400).json({ error: errorMessage(error) || "Invalid media path" });
    return undefined;
  }
  if (refuseOutputInUse(res, job)) return undefined;
  if (!fs.existsSync(job.output_path)) {
    res.status(404).json({ error: "Output file not found" });
    return undefined;
  }
  try {
    const result = writeOutputEdits(job, edits, readFinishedOutput(job, job.status === "done"));
    markReviewEdits(job.id, result.written);
    return result;
  } catch (error) {
    res.status(500).json({ error: `Failed to save edits: ${errorMessage(error) || String(error)}` });
    return undefined;
  }
}

export const outputExt = (job: JobRow) => path.extname(job.output_path).slice(1).toLowerCase();
