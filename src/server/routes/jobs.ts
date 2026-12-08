import { llmWait } from "../llm-wait.js";
import { whisperWait } from "../transcription/backend-wait.js";
import type { Express, Response } from "express";
import path from "node:path";
import fs from "node:fs";
import { getTasks, getTask, restoredTaskError } from "../config.js";
import {
  getJobs,
  getJobsForList,
  countPendingJobs,
  getJob,
  getJobOutputOwner,
  resetJob,
  resetJobs,
  forceJobs,
  forceAllJobs,
  countJobsOfRestoredTasks,
  deleteJob,
  deleteJobs,
  clearFinishedJobs,
  runNextJobs,
  unpinJob,
  type JobRow,
} from "../db.js";
import { MEDIA_DIR } from "../scanner.js";
import {
  runQueueSafely,
  isQueueRunning,
  isWaitingForConnection,
  getCurrentJobId,
  requestStop,
  requestJobCancel,
  getJobAnalyzingSince,
  getJobConnection,
  getActiveJobConnections,
  forceJobFromScratch,
  runNext,
  runOnlyIds,
  startQueue,
} from "../queue.js";
import { forgetConnectionLosses } from "../queue/run-job.js";
import { readSubtitleFileText, applyCueEdits, writeSubtitleFile, type CueEdit } from "../translator/utils.js";
import { resolveTranslatedOutputPath } from "../translator/engine.js";
import { resolveConnectionPool } from "../connections.js";
import { estimateCost } from "../pricing.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import { getWatcherStatus } from "../watcher.js";
import { isQueueStartHeld } from "../gpu-gate.js";
import { getAllSettings } from "../config.js";
import { logger } from "../logger.js";
import type { Job, PreviewLine } from "../../shared/jobs.js";
import type { QualityFlag } from "../../shared/quality.js";
import { cuesOf, normalizeTimeToMs, parseSubtitle, type SubtitleCue } from "../translator/convert.js";
import { alignShorterTranslation } from "../translator/cues.js";
import { bilingualSrt, matchBilingualClocks, parseTimedTrack } from "../translator/bilingual.js";
import { queueFileTranslation, type FileTranslationTarget } from "../file-translation.js";
import { listActiveBatches } from "../translation-batches.js";
import { parsePositiveInteger, parsePositiveIntegerArray } from "./validation.js";
import { sanitizeLanguageName } from "../language-codes.js";
import { errorMessage } from "../errors.js";
import { removeJobPartialOutput } from "../job-output.js";
import { readSettings } from "../settings-schema.js";
import { checkDocument, jobQualityLanguage, qualityFormat } from "../translator/quality-file.js";
import type { SubtitleFormat } from "../translator/srt-vtt.js";

const keptBack = (restored: number) =>
  restored > 0 ? `; kept back ${restored} whose translation task was restored without its language` : "";

// Enrich job rows with task data (since settings/tasks are in config, not SQL JOIN).
// Also surfaces token usage + an APPROXIMATE est_cost: jobs don't store which
// model ran, so we derive the model from the current connection pool primary
// (best-effort) and price the accumulated tokens. Unknown/local models → null.
function enrichJobs(jobs: JobRow[]): Job[] {
  const tasks = getTasks();
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const { pool } = resolveConnectionPool(getAllSettings());
  const primaryModel = pool[0]?.model || "";
  return jobs.map((job) => {
    const task = taskMap.get(job.task_id);
    const inputTokens = Number(job.input_tokens) || 0;
    const outputTokens = Number(job.output_tokens) || 0;
    return {
      ...job,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      est_cost: estimateCost(primaryModel, inputTokens, outputTokens),
      target_lang: task?.target_lang || "",
      lang_code: task?.lang_code || "",
      source_lang: task?.source_lang || "",
      // Which machine (LLM connection) a translating job runs on; null otherwise.
      connection: job.status === "translating" ? getJobConnection(job.id) : null,
      analyzing_since: job.status === "translating" ? getJobAnalyzingSince(job.id) : null,
    };
  });
}

// A stopped or failed job leaves its in-flight .part beside the media; deleting
// the job must take that with it.
function removePartialsOfDeleted(before: JobRow[]) {
  const remaining = new Set(getJobs().map((job) => job.id));
  for (const job of before) {
    if (!remaining.has(job.id)) removeJobPartialOutput(job.output_path);
  }
}

// A single-job reset/force/delete that changed no row was refused either because
// a worker is translating the job (409), its task was restored without a
// language (409), or there is no such job (404).
function rejectUnchanged(res: Response, id: number) {
  const job = getJob(id);
  if (job?.status === "translating") return res.status(409).json({ error: "Job is translating" });
  const task = job && getTask(job.task_id);
  if (task?.restored) return res.status(409).json({ error: restoredTaskError(task) });
  return res.status(404).json({ error: "Job not found" });
}

/** Answers 409 when another job claims the output or a worker is translating it; true when it did. */
export function refuseOutputInUse(res: Response, job: JobRow): boolean {
  const owner = getJobOutputOwner(job.output_path);
  if (!owner || (owner.id === job.id && owner.status !== "translating")) return false;
  res.status(409).json({ error: "This output belongs to another job or is being translated", code: "output_in_use" });
  return true;
}

/** Each preview row's quality flags; a translation missing cues puts each on its source row. */
function previewFlags(
  content: string,
  format: SubtitleFormat,
  language: string,
  rows: number[] | undefined,
): Map<number, QualityFlag[]> {
  const byRow = new Map<number, QualityFlag[]>();
  for (const flag of checkDocument(content, format, language)) {
    const row = rows ? rows[flag.index - 1] : flag.index - 1;
    byRow.set(row, [...(byRow.get(row) ?? []), flag]);
  }
  return byRow;
}

// Runs the jobs a request queued, and only those: a queue the person stopped
// keeps its other waiting jobs. A run already under way takes them on.
function runJobs(ids: number[]) {
  setTimeout(() => runQueueSafely(ids), 100);
}

export function registerJobsRoutes(app: Express): void {
  // ======== Jobs ========
  app.get("/api/jobs", (_req, res) => {
    res.json({
      jobs: enrichJobs(getJobsForList()),
      queueRunning: isQueueRunning(),
      currentJobId: getCurrentJobId(),
      batches: listActiveBatches(),
    });
  });

  app.post("/api/jobs/:id/retry", (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (resetJob(id) === 0) return rejectUnchanged(res, id);
    forgetConnectionLosses(id);
    logger.info("queue", `Job #${id} reset to pending (retry)`, id);
    runJobs([id]);
    res.json({ ok: true });
  });

  // Translate one library subtitle into one language without changing the
  // global tasks; a language with no task gets a disabled one.
  app.post("/api/jobs/translate-file", (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.srtPath !== "string" || !body.srtPath)
      return res.status(400).json({ error: "srtPath is required" });
    let target: FileTranslationTarget;
    if (body.taskId !== undefined) {
      const taskId = parsePositiveInteger(body.taskId);
      if (taskId === null) return res.status(400).json({ error: "taskId must be a positive integer" });
      target = { taskId };
    } else {
      const langCode = typeof body.langCode === "string" ? body.langCode.trim() : "";
      const targetLang = typeof body.targetLang === "string" ? sanitizeLanguageName(body.targetLang) : "";
      if (!langCode || !targetLang)
        return res.status(400).json({ error: "Either taskId, or both langCode and targetLang, are required" });
      target = { langCode, targetLang };
    }

    const result = queueFileTranslation(body.srtPath, target);
    if (result.kind === "rejected") return res.status(result.status).json({ error: result.error });
    runJobs([result.jobId]);
    res.json({ ok: true, jobId: result.jobId, taskId: result.taskId, created: result.kind === "queued" });
  });

  app.post("/api/jobs/retry-selected", (req, res) => {
    const rawIds = (req.body as { ids?: unknown })?.ids;
    if (!Array.isArray(rawIds)) return res.status(400).json({ error: "ids must be an array" });

    const ids = rawIds.filter((v): v is number => typeof v === "number" && Number.isInteger(v));
    const reset = resetJobs(ids);
    const restored = countJobsOfRestoredTasks(ids, ["error"]);
    for (const id of reset) forgetConnectionLosses(id);
    logger.info("queue", `Reset ${reset.length} selected error jobs to pending${keptBack(restored)}`);
    if (reset.length > 0) runJobs(reset);
    res.json({ ok: true, updated: reset.length, restored });
  });

  app.post("/api/jobs/:id/force", (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (forceJobFromScratch(id) === 0) return rejectUnchanged(res, id);
    logger.info("queue", `Job #${id} marked for force re-translate`, id);
    runJobs([id]);
    res.json({ ok: true });
  });

  // Cancels one translating job: its LLM calls are aborted and it ends as a
  // cancelled error, while the queue keeps running with the next pending job.
  app.post("/api/jobs/:id/cancel", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const job = getJob(id);
    if (!job) return res.status(404).json({ error: "Job not found" });
    if (job.status !== "translating") return res.status(409).json({ error: "Job is not translating" });
    if (!requestJobCancel(id)) return res.status(409).json({ error: "Job is not translating" });
    res.json({ ok: true });
  });

  app.post("/api/jobs/force-selected", (req, res) => {
    const rawIds = (req.body as { ids?: unknown })?.ids;
    if (!Array.isArray(rawIds)) return res.status(400).json({ error: "ids must be an array" });

    const ids = rawIds.filter((v): v is number => typeof v === "number" && Number.isInteger(v));
    const forced = forceJobs(ids);
    // A job forceJobs refused is translating now, and its files are in use.
    for (const id of ids) {
      const job = getJob(id);
      if (job?.force && job.status === "pending") removeJobPartialOutput(job.output_path, job.id);
    }
    const restored = countJobsOfRestoredTasks(ids, ["done", "skipped"]);
    logger.info("queue", `Marked ${forced.length} selected jobs for force re-translate${keptBack(restored)}`);
    if (forced.length > 0) runJobs(forced);
    res.json({ ok: true, updated: forced.length, restored });
  });

  app.post("/api/jobs/run-next", (req, res) => {
    const ids = parsePositiveIntegerArray((req.body as { ids?: unknown })?.ids);
    if (!ids) return res.status(400).json({ error: "ids must be an array of positive integers" });
    const moved = runNextJobs(ids);
    logger.info("queue", `Moved ${moved.length} job${moved.length === 1 ? "" : "s"} to the front of the queue`);
    if (moved.length > 0) runNext(moved);
    res.json({ ok: true, moved: moved.length, ignored: ids.length - moved.length });
  });

  app.post("/api/jobs/:id/unpin", (req, res) => {
    const id = parseInt(req.params.id, 10);
    unpinJob(id);
    logger.info("queue", `Job #${id} moved back in the queue`, id);
    res.json({ ok: true });
  });

  app.post("/api/jobs/force-all", (_req, res) => {
    forceAllJobs();
    logger.info("queue", "All done/skipped jobs marked for force re-translate");
    setTimeout(() => runQueueSafely(), 100);
    res.json({ ok: true });
  });

  app.delete("/api/jobs/:id", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const job = getJob(id);
    if (deleteJob(id) === 0) return rejectUnchanged(res, id);
    if (job) removeJobPartialOutput(job.output_path);
    res.json({ ok: true });
  });

  app.post("/api/jobs/delete-selected", (req, res) => {
    const rawIds = (req.body as { ids?: unknown })?.ids;
    if (!Array.isArray(rawIds)) return res.status(400).json({ error: "ids must be an array" });

    const ids = rawIds.filter((v): v is number => typeof v === "number" && Number.isInteger(v));
    const before = getJobs();
    const deleted = deleteJobs(ids);
    removePartialsOfDeleted(before);
    logger.info("queue", `Deleted ${deleted} selected pending jobs from queue`);
    res.json({ ok: true, deleted });
  });

  app.post("/api/jobs/clear", (req, res) => {
    // Optional `ids`: clear only these jobs' finished rows (a Library folder's), not every folder's.
    const rawIds = (req.body as { ids?: unknown } | undefined)?.ids;
    if (rawIds !== undefined && !Array.isArray(rawIds)) return res.status(400).json({ error: "ids must be an array" });
    const ids = rawIds?.filter((v): v is number => typeof v === "number" && Number.isInteger(v));
    const before = getJobs();
    const cleared = clearFinishedJobs(ids);
    removePartialsOfDeleted(before);
    logger.info("queue", `Cleared ${cleared} finished jobs`);
    res.json({ ok: true, cleared });
  });

  // ======== Subtitle Preview (Feature 7) ========
  app.get("/api/jobs/:id/preview", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const job = getJob(id);
    if (!job) return res.status(404).json({ error: "Job not found" });

    const complete = job.status === "done";
    let sourcePath: string;
    let previewTarget = "";
    let hasPartial = false;
    try {
      sourcePath = assertMediaPathAllowed(job.srt_path, MEDIA_DIR);
      if (job.output_path) {
        const outputPath = assertMediaPathAllowed(job.output_path, MEDIA_DIR);
        const candidate = complete ? job.output_path : resolveTranslatedOutputPath(job.output_path);
        hasPartial = candidate !== job.output_path;
        previewTarget = hasPartial ? assertMediaPathAllowed(candidate, MEDIA_DIR) : outputPath;
      }
    } catch (error) {
      return res.status(400).json({ error: errorMessage(error) || "Invalid media path" });
    }

    try {
      const srcExt = path.extname(job.srt_path).slice(1).toLowerCase();
      const source = parseTimedTrack(readSubtitleFileText(sourcePath), srcExt);

      const task = getTask(job.task_id);
      let trgCues: SubtitleCue[] = [];
      let hasBilingualClocks = false;
      let flagsByRow: Map<number, QualityFlag[]> | undefined;
      const hasTarget = Boolean(previewTarget) && fs.existsSync(previewTarget);
      if (hasTarget) {
        const trgExt = path.extname(job.output_path).slice(1).toLowerCase();
        const content = readSubtitleFileText(previewTarget);
        if (hasPartial) {
          // Partial files include source placeholders with no translation provenance.
          trgCues = cuesOf(parseSubtitle(content, trgExt));
        } else {
          const target = parseTimedTrack(content, trgExt);
          hasBilingualClocks = complete && Boolean(matchBilingualClocks(source, target));
          const rows = complete ? alignShorterTranslation(source, target) : undefined;
          const format = qualityFormat(job.output_path);
          if (complete && format && readSettings().quality_checks) {
            flagsByRow = previewFlags(content, format, jobQualityLanguage(task), rows);
          }
          trgCues = target.cues;
          if (rows) {
            trgCues = [];
            target.cues.forEach((cue, index) => {
              trgCues[rows[index]] = cue;
            });
          }
        }
      }
      // Times in milliseconds whatever the format: an ASS cue carries them as
      // "0:00:01.00" strings, which the preview's timecode column cannot read.
      const lines: PreviewLine[] = source.cues.map((cue, i) => ({
        index: i + 1,
        start: normalizeTimeToMs(cue.data?.start),
        end: normalizeTimeToMs(cue.data?.end),
        original: cue.data?.text || "",
        translated: trgCues[i]?.data?.text || "",
        ...(flagsByRow && { flags: flagsByRow.get(i) ?? [] }),
      }));

      const outputOwner = complete ? getJobOutputOwner(job.output_path) : undefined;
      res.json({
        srtPath: job.srt_path,
        outputPath: job.output_path,
        targetLang: task?.target_lang || "",
        analysis: job.analysis_context || "",
        totalLines: lines.length,
        lines,
        canDownloadBilingual: hasBilingualClocks && (!outputOwner || outputOwner.id === id),
      });
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  });

  // Apply manual translated-line edits to the OUTPUT file and re-export. Body:
  // { edits: Array<{ index: number; text: string }> } where `index` is the
  // 1-based cue index from the preview rows. Source file is never touched.
  app.put("/api/jobs/:id/cues", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const job = getJob(id);
    if (!job) return res.status(404).json({ error: "Job not found" });

    // Defense-in-depth: confirm the DB-stored output path is under MEDIA_DIR
    // before we write to it.
    try {
      assertMediaPathAllowed(job.output_path, MEDIA_DIR);
    } catch (error) {
      return res.status(400).json({ error: errorMessage(error) || "Invalid media path" });
    }

    if (refuseOutputInUse(res, job)) return;

    const rawEdits = (req.body as { edits?: unknown })?.edits;
    if (!Array.isArray(rawEdits)) {
      return res.status(400).json({ error: "edits must be an array" });
    }

    // Coerce to well-typed edits; malformed entries are dropped here and any
    // out-of-range indices are skipped (and counted) inside applyCueEdits.
    let edits: CueEdit[] = rawEdits
      .filter((e): e is CueEdit => {
        const candidate = e as { index?: unknown; text?: unknown } | null;
        return (
          typeof candidate?.index === "number" && Number.isFinite(candidate.index) && typeof candidate.text === "string"
        );
      })
      .map((e) => ({ index: Math.trunc(e.index), text: e.text }));

    if (!fs.existsSync(job.output_path)) {
      return res.status(404).json({ error: "Output file not found" });
    }

    try {
      const ext = path.extname(job.output_path).slice(1).toLowerCase();
      const content = readSubtitleFileText(job.output_path);
      if (job.status === "done" && fs.existsSync(job.srt_path)) {
        const sourcePath = assertMediaPathAllowed(job.srt_path, MEDIA_DIR);
        const srcExt = path.extname(job.srt_path).slice(1).toLowerCase();
        const source = { ext: srcExt, cues: cuesOf(parseSubtitle(readSubtitleFileText(sourcePath), srcExt)) };
        const target = { ext, cues: cuesOf(parseSubtitle(content, ext)) };
        const rows = alignShorterTranslation(source, target);
        if (rows) {
          const positions = new Map(rows.map((row, index) => [row + 1, index + 1]));
          edits = edits.map((edit) => ({ ...edit, index: positions.get(edit.index) ?? 0 }));
        }
      }
      const { output, updated } = applyCueEdits(content, ext, edits);
      writeSubtitleFile(job.output_path, output, MEDIA_DIR);
      res.json({ ok: true, updated });
    } catch (error) {
      res.status(500).json({
        error: `Failed to save edits: ${errorMessage(error) || String(error)}`,
      });
    }
  });

  // Download the translated OUTPUT file as an attachment.
  app.get("/api/jobs/:id/download", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const job = getJob(id);
    if (!job) return res.status(404).json({ error: "Job not found" });
    const bilingual = req.query.format === "bilingual";
    if (bilingual && job.status !== "done") {
      return res.status(409).json({ error: "Bilingual export requires a completed translation" });
    }
    const outputOwner = bilingual ? getJobOutputOwner(job.output_path) : undefined;
    if (outputOwner && outputOwner.id !== id) {
      return res.status(409).json({ error: "This output belongs to another job" });
    }
    // Defense-in-depth: confirm the DB-stored output path is under MEDIA_DIR
    // before reading it off disk.
    let outputPath: string;
    let sourcePath = "";
    try {
      outputPath = assertMediaPathAllowed(job.output_path, MEDIA_DIR);
      if (bilingual) sourcePath = assertMediaPathAllowed(job.srt_path, MEDIA_DIR);
    } catch (error) {
      return res.status(400).json({ error: errorMessage(error) || "Invalid media path" });
    }
    if (!fs.existsSync(outputPath)) {
      return res.status(404).json({ error: "Output file not found" });
    }

    try {
      const filename = path.basename(job.output_path);
      const basename = bilingual ? `${path.parse(filename).name}.bilingual.srt` : filename;
      const ext = path.extname(basename).slice(1).toLowerCase();
      const contentType = ext === "vtt" ? "text/vtt; charset=utf-8" : "text/plain; charset=utf-8";
      const translated = readSubtitleFileText(outputPath);
      const content = bilingual
        ? bilingualSrt(
            { content: readSubtitleFileText(sourcePath), ext: path.extname(job.srt_path).slice(1).toLowerCase() },
            { content: translated, ext: path.extname(filename).slice(1).toLowerCase() },
          )
        : translated;
      if (content === null) {
        return res.status(409).json({ error: "Source and translated cues do not have matching times" });
      }
      res.setHeader("Content-Type", contentType);
      // RFC 6266: the real name as RFC 5987 UTF-8, after a plain ASCII fallback (only
      // printable ASCII, so a name cannot break out of the header). encodeURIComponent
      // leaves '()* as they are, which RFC 5987 forbids, and Chromium then drops the name.
      const asciiName = basename.replace(/[^\x20-\x7e]|["\\%]/g, "_");
      const utf8Name = encodeURIComponent(basename).replace(
        /['()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      res.setHeader("Content-Disposition", `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`);
      res.send(content);
    } catch (error) {
      res.status(500).json({
        error: `Failed to download: ${errorMessage(error) || String(error)}`,
      });
    }
  });

  // ======== Queue ========
  app.post("/api/queue/start", (req, res) => {
    const rawIds = (req.body as { ids?: unknown })?.ids;
    const ids = rawIds === undefined ? undefined : parsePositiveIntegerArray(rawIds);
    if (rawIds !== undefined && !ids) {
      return res.status(400).json({ error: "ids must be an array of positive integers" });
    }
    res.json({ ok: true, outcome: startQueue(ids ?? undefined) });
  });

  app.post("/api/queue/stop", (_req, res) => {
    requestStop();
    res.json({ ok: true, message: "Stop requested" });
  });

  app.get("/api/queue/status", (_req, res) => {
    const currentId = getCurrentJobId();
    const currentJob = currentId ? getJob(currentId) : null;
    res.json({
      running: isQueueRunning(),
      waitingForGpu: isQueueStartHeld(),
      waitingForConnection: isWaitingForConnection(),
      dependencyWaits: [whisperWait.status(), llmWait.status()].filter((wait) => wait !== null),
      currentJobId: currentId,
      currentJob: currentJob ? enrichJobs([currentJob])[0] : null,
      // Parallel mode runs several jobs at once, each pinned to a connection
      // ("machine"); the dashboard shows the pairing.
      activeConnections: getActiveJobConnections(),
      pendingCount: countPendingJobs(),
      watcherRunning: getWatcherStatus().running,
      runOnly: runOnlyIds(),
    });
  });
}
