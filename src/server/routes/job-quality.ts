import fs from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Express } from "express";
import {
  type BulkQualityFixResult,
  QUALITY_KINDS,
  type QualityFixRefusal,
  type QualityFixResult,
  type QualityKind,
  type QualityKindCount,
} from "../../shared/quality.js";
import { getTask } from "../config.js";
import { getJob, type JobRow } from "../db.js";
import { errorMessage } from "../errors.js";
import { writeFinishedOutput } from "../finished-output.js";
import { folderMoveHolding, heldMessage } from "../folder-move-lock.js";
import { logger } from "../logger.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import { assessDocument, fixDocument, jobQualityLanguage, qualityFormat } from "../translator/quality-file.js";
import { readSubtitleFileText } from "../translator/utils.js";
import { OUTPUT_IN_USE, outputInUse } from "./job-cues.js";
import { parsePositiveIntegerArray } from "./validation.js";

const isQualityKind = (value: unknown): value is QualityKind => (QUALITY_KINDS as readonly unknown[]).includes(value);

function parseKinds(value: unknown): QualityKind[] | null {
  return Array.isArray(value) && value.length > 0 && value.every(isQualityKind) ? value : null;
}

/** Why Fix left a file alone, with the answer the one-file route gives for it. */
interface Refusal {
  reason: QualityFixRefusal;
  status: number;
  error: string;
  code?: string;
  playlistId?: string;
}

type FixOutcome = { refused: Refusal } | { fixed: number; remaining: QualityKindCount[] };

const refuse = (reason: QualityFixRefusal, status: number, error: string, code?: string): FixOutcome => ({
  refused: { reason, status, error, ...(code && { code }) },
});

/** Fix of `kinds` on a finished translation's output. It changes end times and line breaks only, never the source. */
function fixJobOutput(job: JobRow, kinds: readonly QualityKind[]): FixOutcome {
  if (job.status !== "done") return refuse("not_finished", 409, "Only a finished translation can be fixed");
  try {
    assertMediaPathAllowed(job.output_path, MEDIA_DIR);
  } catch (error) {
    return refuse("failed", 400, errorMessage(error) || "Invalid media path");
  }
  const hold = folderMoveHolding(job.output_path);
  if (hold)
    return {
      refused: {
        reason: "in_use",
        status: 409,
        error: heldMessage(hold),
        code: "folder_move_pending",
        playlistId: hold.playlistId,
      },
    };
  if (outputInUse(job)) return refuse("in_use", 409, OUTPUT_IN_USE, "output_in_use");
  if (!fs.existsSync(job.output_path)) return refuse("missing", 404, "Output file not found");
  const format = qualityFormat(job.output_path);
  if (!format) return refuse("unsupported", 409, "Quality fixes cover SRT and VTT files");

  try {
    const language = jobQualityLanguage(getTask(job.task_id));
    const content = readSubtitleFileText(job.output_path);
    const { output, fixed } = fixDocument(content, format, kinds, language);
    if (fixed > 0) writeFinishedOutput(job, output);
    const remaining = assessDocument(fixed > 0 ? output : content, format, language).counts;
    const left = remaining.reduce((total, entry) => total + entry.count, 0);
    logger.info("translate", `Quality fix (${kinds.join(", ")}): ${fixed} cue(s) fixed, ${left} flag(s) left`, job.id);
    return { fixed, remaining };
  } catch (error) {
    return refuse("failed", 500, `Failed to fix: ${errorMessage(error) || String(error)}`);
  }
}

/** Fix of every kind on each job in turn, one a turn of the event loop so the server keeps answering. */
async function fixJobOutputs(ids: readonly number[]): Promise<BulkQualityFixResult> {
  const result: BulkQualityFixResult = { ok: true, fixed: 0, files: 0, unchanged: 0, skipped: [] };
  for (const id of ids) {
    await nextTurn();
    const job = getJob(id);
    const outcome = job ? fixJobOutput(job, QUALITY_KINDS) : refuse("not_finished", 404, "Job not found");
    if ("refused" in outcome) result.skipped.push({ id, reason: outcome.refused.reason });
    else if (outcome.fixed > 0) {
      result.fixed += outcome.fixed;
      result.files++;
    } else result.unchanged++;
  }
  return result;
}

export function registerJobQualityRoutes(app: Express): void {
  app.post("/api/jobs/quality-fix", async (req, res) => {
    const ids = parsePositiveIntegerArray((req.body as { ids?: unknown } | undefined)?.ids);
    if (!ids || ids.length === 0) return res.status(400).json({ error: "ids must be a non-empty array of job ids" });
    const result = await fixJobOutputs(ids);
    logger.info(
      "translate",
      `Quality fix of ${ids.length} file(s): ${result.fixed} cue(s) fixed in ${result.files}, ${result.skipped.length} skipped`,
    );
    res.json(result);
  });

  app.post("/api/jobs/:id/quality-fix", (req, res) => {
    const job = getJob(parseInt(req.params.id, 10));
    if (!job) return res.status(404).json({ error: "Job not found" });
    const kinds = parseKinds((req.body as { kinds?: unknown } | undefined)?.kinds);
    if (!kinds)
      return res.status(400).json({ error: `kinds must be a non-empty array of ${QUALITY_KINDS.join(", ")}` });
    const outcome = fixJobOutput(job, kinds);
    if ("refused" in outcome) {
      const { status, error, code, playlistId } = outcome.refused;
      return res.status(status).json({ error, ...(code && { code }), ...(playlistId && { playlistId }) });
    }
    const result: QualityFixResult = { ok: true, ...outcome };
    res.json(result);
  });
}
