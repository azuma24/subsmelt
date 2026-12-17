import path from "node:path";
import type { Express } from "express";
import { getAllSettings, getTask, restoredTaskError } from "../config.js";
import { resolveConnectionPool } from "../connections.js";
import { getJob } from "../db.js";
import { changingFiles, folderMoveHolding, heldMessage } from "../folder-move-lock.js";
import { availablePool } from "../queue.js";
import { writeJobTitle } from "../queue/titles.js";
import { readSettings } from "../settings-schema.js";
import { recordUsage } from "../usage.js";
import { translationStatus } from "../../shared/jobs.js";
import { DEFAULT_TEMPERATURE } from "../../shared/llm.js";

interface Refused {
  status: number;
  error: string;
}

// Shorter than a translation's wait: the person is looking at the preview while this runs.
const MIN_TIMEOUT_MS = 5_000;

/**
 * A finished job's translated title: the one saved beside its output, else
 * one asked of the LLM once and saved there, so the next preview has it at once.
 */
export function registerJobTitleRoutes(app: Express): void {
  app.post("/api/jobs/:id/title", async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const job = getJob(id);
    if (!job) return res.status(404).json({ error: "Job not found" });
    if (translationStatus(job) !== "done") return res.status(409).json({ error: "The translation is not finished" });
    const task = getTask(job.task_id);
    // The upgrade could not recover this task's language: there is no language to put the title in.
    if (task?.restored) return res.status(409).json({ error: restoredTaskError(task) });
    const primary = availablePool(resolveConnectionPool(getAllSettings()).pool)[0];
    if (!primary) return res.status(409).json({ error: "No LLM connection is set up" });

    // Counted as work on the folder's files, so a folder move waits for the title to be saved where the output is.
    const outcome = await changingFiles(async (): Promise<Refused | { title: string }> => {
      const current = getJob(id);
      if (!current) return { status: 404, error: "Job not found" };
      const hold = folderMoveHolding(current.output_path);
      if (hold) return { status: 409, error: heldMessage(hold) };
      const title = await writeJobTitle(current, "Preview title", {
        langCode: task?.lang_code || "?",
        targetLang: task?.target_lang || "",
        connection: primary,
        temperature: DEFAULT_TEMPERATURE,
        disableToolCalls: true,
        requestTimeoutMs: Math.max(MIN_TIMEOUT_MS, readSettings().request_timeout_s * 1000),
        onUsage: (u) =>
          recordUsage({ ...u, jobId: current.id, src: current.srt_path, srtName: path.basename(current.srt_path) }),
      });
      return title === null ? { status: 502, error: "The title could not be translated" } : { title };
    });
    if ("error" in outcome) return res.status(outcome.status).json({ error: outcome.error });
    return res.json({ title: outcome.title });
  });
}
