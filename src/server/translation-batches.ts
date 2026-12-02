import { getTasks } from "./config.js";
import db, { getJob, getJobs } from "./db.js";
import { removeJobPartialOutput } from "./job-output.js";
import { logger } from "./logger.js";
import { cancelJob } from "./queue/state.js";
import type { BatchState, FolderScope, TranslationBatch } from "../shared/translation-batches.js";

interface BatchRow {
  id: number;
  folder: string;
  scope: FolderScope;
  task_id: number;
  state: BatchState;
  total: number;
  created_at: string;
  open: number;
  translating: number;
  failed: number;
}

const TRANSITIONS: Record<"pause" | "resume" | "cancel", { from: BatchState[]; to: BatchState }> = {
  pause: { from: ["running"], to: "paused" },
  resume: { from: ["paused"], to: "running" },
  cancel: { from: ["running", "paused"], to: "cancelled" },
};
export type BatchAction = keyof typeof TRANSITIONS;

export function createBatch(batch: { folder: string; scope: FolderScope; taskId: number }): number {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO translation_batches (folder, scope, task_id) VALUES (?, ?, ?)")
    .run(batch.folder, batch.scope, batch.taskId);
  return Number(lastInsertRowid);
}

export function setBatchTotal(id: number, total: number): void {
  db.prepare("UPDATE translation_batches SET total = ? WHERE id = ?").run(total, id);
}

function settleFinishedBatches(): void {
  db.prepare(
    `UPDATE translation_batches SET state = 'done' WHERE state = 'running' AND NOT EXISTS
     (SELECT 1 FROM jobs WHERE jobs.batch_id = translation_batches.id AND jobs.status IN ('pending', 'translating'))`,
  ).run();
}

export function listActiveBatches(): TranslationBatch[] {
  settleFinishedBatches();
  const rows = db
    .prepare(
      `SELECT b.id, b.folder, b.scope, b.task_id, b.state, b.total, b.created_at,
        COUNT(CASE WHEN j.status IN ('pending', 'translating') THEN 1 END) AS open,
        COUNT(CASE WHEN j.status = 'translating' THEN 1 END) AS translating,
        COUNT(CASE WHEN j.status = 'error' THEN 1 END) AS failed
      FROM translation_batches b LEFT JOIN jobs j ON j.batch_id = b.id
      WHERE b.state IN ('running', 'paused') GROUP BY b.id ORDER BY b.id`,
    )
    .all() as BatchRow[];
  const tasks = new Map(getTasks().map((task) => [task.id, task]));
  return rows.map((row) => ({
    id: row.id,
    folder: row.folder,
    scope: row.scope,
    taskId: row.task_id,
    targetLang: tasks.get(row.task_id)?.target_lang ?? "",
    langCode: tasks.get(row.task_id)?.lang_code ?? "",
    state: row.state,
    createdAt: row.created_at,
    total: row.total,
    settled: Math.max(0, row.total - row.open),
    translating: row.translating,
    failed: row.failed,
  }));
}

export function getBatchState(id: number): BatchState | undefined {
  return (db.prepare("SELECT state FROM translation_batches WHERE id = ?").get(id) as { state: BatchState } | undefined)
    ?.state;
}

export function hasRunningBatchWork(): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM jobs JOIN translation_batches b ON b.id = jobs.batch_id
         WHERE jobs.status = 'pending' AND b.state = 'running' LIMIT 1`,
      )
      .get(),
  );
}

export type BatchActionResult = { kind: "changed"; state: BatchState } | { kind: "missing" } | { kind: "refused" };

export function applyBatchAction(id: number, action: BatchAction): BatchActionResult {
  const state = getBatchState(id);
  if (state === undefined) return { kind: "missing" };
  const { from, to } = TRANSITIONS[action];
  if (!from.includes(state)) return { kind: "refused" };
  if (action !== "cancel") {
    db.prepare("UPDATE translation_batches SET state = ? WHERE id = ?").run(to, id);
    logger.info("queue", `Folder translation #${id} ${action === "pause" ? "paused" : "resumed"}`);
    return { kind: "changed", state: to };
  }
  const pending = getJobs("pending").filter((job) => job.batch_id === id);
  const removed = db.transaction(() => {
    db.prepare("UPDATE translation_batches SET state = 'cancelled' WHERE id = ?").run(id);
    return db.prepare("DELETE FROM jobs WHERE batch_id = ? AND status = 'pending'").run(id).changes;
  })();
  for (const job of pending) if (!getJob(job.id)) removeJobPartialOutput(job.output_path);
  for (const job of getJobs("translating")) if (job.batch_id === id) cancelJob(job.id);
  logger.info("queue", `Folder translation #${id} cancelled: ${removed} waiting translation(s) removed`);
  return { kind: "changed", state: "cancelled" };
}
