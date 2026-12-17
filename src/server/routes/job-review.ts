import fs from "node:fs";
import path from "node:path";
import type { Express, Response } from "express";
import { getAllSettings, getTask, restoredTaskError } from "../config.js";
import { resolveConnectionPool } from "../connections.js";
import { dropQueuedReview, getJob, type JobRow, requestJobReview } from "../db.js";
import { errorMessage } from "../errors.js";
import { logger } from "../logger.js";
import { requestJobCancel, runQueueSafely } from "../queue.js";
import { announceReview } from "../queue/review-now.js";
import { jobReview, jobReviewFlag, setReviewFlagDismissed } from "../review-flags.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import { removeCueProgress } from "../translator/cue-progress.js";
import { isSafeReplacement } from "../translator/review-pass.js";
import { reviewStateOf } from "../../shared/jobs.js";
import {
  type ApplyAllResult,
  type ApplySkip,
  isActiveReviewMode,
  isOpenReviewFlag,
  isReviewableOutput,
  type JobReviewFlag,
} from "../../shared/review.js";
import { outputExt, refuseOutputInUse, writeJobEdits } from "./job-cues.js";
import { parsePositiveInteger } from "./validation.js";

/** The job and flagged line a review-flag route names, or undefined once it has answered 404. */
function flaggedLine(res: Response, rawId: string, rawIndex: string): { job: JobRow; flag: JobReviewFlag } | undefined {
  const job = getJob(parseInt(rawId, 10));
  const index = parsePositiveInteger(rawIndex);
  const flag = job && index !== null ? jobReviewFlag(job.id, index) : undefined;
  if (job && flag) return { job, flag };
  res.status(404).json({ error: job ? "This line has no review flag" : "Job not found" });
  return undefined;
}

const suggestionEdit = (flag: JobReviewFlag & { suggestion: string }) => ({
  index: flag.index,
  text: flag.suggestion,
  expected: flag.translation,
});

export function registerJobReviewRoutes(app: Express): void {
  // Runs the review alone on a finished translation, through the queue like any job.
  app.post("/api/jobs/:id/review", (req, res) => {
    const job = getJob(parseInt(req.params.id, 10));
    if (!job) return res.status(404).json({ error: "Job not found" });
    // The mode is the one the owner confirmed, never the setting as it stands now: Fix rewrites the file.
    const mode = (req.body as { mode?: unknown } | undefined)?.mode;
    if (!isActiveReviewMode(mode)) {
      return res.status(400).json({ error: "mode must be flag or fix", code: "review_mode_invalid" });
    }
    if (refuseReviewNow(res, job)) return;
    if (requestJobReview(job.id, mode) === 0) {
      return res.status(409).json({ error: "Only a finished translation can be reviewed", code: "review_not_done" });
    }
    logger.info("queue", `Review queued for ${path.basename(job.output_path)} (${mode} mode)`, job.id);
    announceReview(job.id, "queued");
    setTimeout(() => runQueueSafely([job.id]), 100);
    res.json({ ok: true, mode });
  });

  // Cancels a review asked for by hand: one that waits leaves the queue with
  // nothing kept to resume, one that runs is aborted. The job stays done.
  app.delete("/api/jobs/:id/review", (req, res) => {
    const job = getJob(parseInt(req.params.id, 10));
    if (!job) return res.status(404).json({ error: "Job not found" });
    if (dropQueuedReview(job.id) > 0) {
      removeCueProgress(job.output_path);
      logger.info("queue", `Review of ${path.basename(job.output_path)} taken out of the queue`, job.id);
      announceReview(job.id, null);
      return res.json({ ok: true });
    }
    if (reviewStateOf(job) === "running" && requestJobCancel(job.id)) return res.json({ ok: true });
    res.status(409).json({ error: "This job has no review waiting or running", code: "review_not_active" });
  });

  // Writes the suggestion the job's last review left on one line, as long as
  // the line still holds the text the review read.
  app.post("/api/jobs/:id/review-flags/:index/apply", (req, res) => {
    const found = flaggedLine(res, req.params.id, req.params.index);
    if (!found) return;
    const { job, flag } = found;
    if (flag.suggestion === undefined) return res.status(404).json({ error: "This line has no suggestion to apply" });
    if (!isSafeReplacement(flag.translation, flag.suggestion, outputExt(job))) {
      return res.status(422).json({
        error: "This suggestion would change the line's breaks, tags or cues, so it is not applied",
        code: "review_suggestion_unsafe",
      });
    }
    const result = writeJobEdits(res, job, [suggestionEdit({ ...flag, suggestion: flag.suggestion })]);
    if (!result) return;
    if (result.changed.length > 0) {
      return res.status(409).json({ error: "The line changed since the review", code: "review_line_changed" });
    }
    res.json({ ok: true, updated: result.updated });
  });

  // Writes every suggestion still on offer in one write. A line changed since
  // the review, or a suggestion the guard refuses now, is skipped and counted.
  app.post("/api/jobs/:id/review-flags/apply", (req, res) => {
    const job = getJob(parseInt(req.params.id, 10));
    if (!job) return res.status(404).json({ error: "Job not found" });
    const offered = (jobReview(job)?.flags ?? []).flatMap((flag) =>
      isOpenReviewFlag(flag) && flag.suggestion !== undefined ? [{ ...flag, suggestion: flag.suggestion }] : [],
    );
    const ext = outputExt(job);
    const safe = offered.filter((flag) => isSafeReplacement(flag.translation, flag.suggestion, ext));
    const result = writeJobEdits(res, job, safe.map(suggestionEdit));
    if (!result) return;
    const skipped = [
      ...result.changed.map((edit) => ({ index: edit.index, reason: "changed" as ApplySkip })),
      ...offered
        .filter((flag) => !safe.includes(flag))
        .map((flag) => ({ index: flag.index, reason: "unsafe" as const })),
    ].sort((a, b) => a.index - b.index);
    const applied = result.written.map((edit) => edit.index);
    logger.info("translate", `Applied ${applied.length} review suggestion(s), skipped ${skipped.length}`, job.id);
    res.json({ applied, skipped } satisfies ApplyAllResult);
  });

  // Dismisses a flag the owner judges wrong, or takes the dismissal back: { dismissed: boolean }.
  app.put("/api/jobs/:id/review-flags/:index", (req, res) => {
    const dismissed = (req.body as { dismissed?: unknown } | undefined)?.dismissed;
    if (typeof dismissed !== "boolean") return res.status(400).json({ error: "dismissed must be true or false" });
    const found = flaggedLine(res, req.params.id, req.params.index);
    if (!found) return;
    setReviewFlagDismissed(found.job.id, found.flag.index, dismissed);
    res.json({ ok: true, dismissed });
  });
}

/** Answers why Review now cannot run on this job, if it cannot. */
function refuseReviewNow(res: Response, job: JobRow): boolean {
  const refuse = (status: number, code: string, error: string) => {
    res.status(status).json({ error, code });
    return true;
  };
  if (job.status !== "done") return refuse(409, "review_not_done", "Only a finished translation can be reviewed");
  const task = getTask(job.task_id);
  if (task?.restored) return refuse(409, "task_restored", restoredTaskError(task));
  if (!isReviewableOutput(job.output_path))
    return refuse(409, "review_unsupported_format", "The review reads SRT, VTT and ASS files");
  try {
    assertMediaPathAllowed(job.output_path, MEDIA_DIR);
  } catch (error) {
    return refuse(400, "invalid_path", errorMessage(error) || "Invalid media path");
  }
  if (!fs.existsSync(job.output_path)) return refuse(404, "output_missing", "The translated file is not on disk");
  if (!fs.existsSync(job.srt_path)) return refuse(404, "source_missing", "The source subtitle is not on disk");
  if (resolveConnectionPool(getAllSettings()).pool.length === 0)
    return refuse(409, "no_connection", "No LLM connection is set up");
  return refuseOutputInUse(res, job);
}
