import path from "node:path";
import type { Express, Response } from "express";
import { cleanupChanges, type CleanupRestoreRefusal, restoreCleanup } from "../cleanup-changes.js";
import { getJob, type JobRow } from "../db.js";
import { errorMessage } from "../errors.js";
import { logger } from "../logger.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import type { CleanupRestoreResult } from "../../shared/transcript-cleanup.js";

const REFUSALS: Record<CleanupRestoreRefusal, string> = {
  transcript_in_use: "A job is translating from this transcript",
  nothing_to_restore: "No line of the transcript still reads what the cleanup wrote",
  cleanup_changed: "The transcript or its cleanup changed since the cleanup changes were listed",
};

/** The job's transcript, or null once a 404 or 400 is sent. */
function jobTranscript(id: string, res: Response): JobRow | null {
  const job = getJob(parseInt(id, 10));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return null;
  }
  try {
    assertMediaPathAllowed(job.srt_path, MEDIA_DIR);
  } catch (error) {
    res.status(400).json({ error: errorMessage(error) || "Invalid media path" });
    return null;
  }
  return job;
}

export function registerJobCleanupRoutes(app: Express): void {
  app.get("/api/jobs/:id/transcript-cleanup", (req, res) => {
    const job = jobTranscript(req.params.id, res);
    if (!job) return;
    try {
      res.json(cleanupChanges(job));
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) || String(error) });
    }
  });

  // Body: { revision: string, lines: number[] }, the list the confirm was read from and the cues it said would go back.
  app.post("/api/jobs/:id/transcript-cleanup/restore", (req, res) => {
    const { revision, lines } = (req.body ?? {}) as { revision?: unknown; lines?: unknown };
    if (typeof revision !== "string" || !revision) {
      return res.status(400).json({ error: "revision must be the revision of the listed cleanup" });
    }
    if (!Array.isArray(lines) || !lines.every((line) => Number.isInteger(line))) {
      return res.status(400).json({ error: "lines must be an array of cue numbers" });
    }
    const job = jobTranscript(req.params.id, res);
    if (!job) return;
    const outcome = restoreCleanup(job.srt_path, { revision, lines });
    if (outcome.status === "refused") {
      return res.status(409).json({ error: REFUSALS[outcome.refusal], code: outcome.refusal });
    }
    if (outcome.status === "failed") {
      return res.status(500).json({ error: `Failed to restore the transcript: ${outcome.error}` });
    }
    const name = path.basename(job.srt_path);
    const kept = outcome.kept ? `; ${outcome.kept} line(s) changed since the cleanup stay as they are` : "";
    logger.info(
      "translate",
      `Restored ${outcome.restored} line(s) of ${name} to their text before the cleanup${kept}`,
      job.id,
      {
        stage: "transcript_cleanup",
      },
    );
    const result: CleanupRestoreResult = { ok: true, restored: outcome.restored, kept: outcome.kept };
    res.json(result);
  });
}
