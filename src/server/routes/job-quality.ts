import fs from "node:fs";
import type { Express } from "express";
import { QUALITY_KINDS, type QualityFixResult, type QualityKind } from "../../shared/quality.js";
import { getTask } from "../config.js";
import { getJob, updateJob } from "../db.js";
import { errorMessage } from "../errors.js";
import { logger } from "../logger.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import { checkDocument, fixDocument, jobQualityLanguage, qualityFormat } from "../translator/quality-file.js";
import { readSubtitleFileText, writeSubtitleFile } from "../translator/utils.js";
import { refuseOutputInUse } from "./jobs.js";

const isQualityKind = (value: unknown): value is QualityKind => (QUALITY_KINDS as readonly unknown[]).includes(value);

function parseKinds(value: unknown): QualityKind[] | null {
  return Array.isArray(value) && value.length > 0 && value.every(isQualityKind) ? value : null;
}

export function registerJobQualityRoutes(app: Express): void {
  // Fixes the selected quality flags in a finished SRT or VTT output by the
  // rules in translator/quality.ts, whether quality checks are on or not.
  // Body: QualityFixRequest. The source file is never touched.
  app.post("/api/jobs/:id/quality-fix", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const job = getJob(id);
    if (!job) return res.status(404).json({ error: "Job not found" });
    const kinds = parseKinds((req.body as { kinds?: unknown } | undefined)?.kinds);
    if (!kinds)
      return res.status(400).json({ error: `kinds must be a non-empty array of ${QUALITY_KINDS.join(", ")}` });
    if (job.status !== "done") return res.status(409).json({ error: "Only a finished translation can be fixed" });
    try {
      assertMediaPathAllowed(job.output_path, MEDIA_DIR);
    } catch (error) {
      return res.status(400).json({ error: errorMessage(error) || "Invalid media path" });
    }
    if (refuseOutputInUse(res, job)) return;
    if (!fs.existsSync(job.output_path)) return res.status(404).json({ error: "Output file not found" });
    const format = qualityFormat(job.output_path);
    if (!format) return res.status(409).json({ error: "Quality fixes cover SRT and VTT files" });

    try {
      const language = jobQualityLanguage(getTask(job.task_id));
      const content = readSubtitleFileText(job.output_path);
      const { output, fixed } = fixDocument(content, format, kinds, language);
      if (fixed > 0) writeSubtitleFile(job.output_path, output, MEDIA_DIR);
      const remaining = checkDocument(fixed > 0 ? output : content, format, language).length;
      updateJob(id, { quality_flags: remaining });
      logger.info(
        "translate",
        `Quality fix (${kinds.join(", ")}): ${fixed} cue(s) fixed, ${remaining} flag(s) left`,
        id,
      );
      const result: QualityFixResult = { ok: true, fixed, remaining };
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: `Failed to fix: ${errorMessage(error) || String(error)}` });
    }
  });
}
