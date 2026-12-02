import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { setLogDb } from "./logger.js";
import type { JobRow, LogRow } from "../shared/jobs.js";
import { logPattern } from "./log-pattern.js";
import { caseKey } from "./media-paths.js";
import { hasAutomaticTranslationRestrictions, isAutomaticTranslationAllowed } from "./transcription/review-gate.js";

const DATA_DIR = process.env.DATA_DIR || "./data";
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, "subsmelt.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.function("review_allows_translation", (subtitle: string, video: string | null, taskId: number) =>
  Number(isAutomaticTranslationAllowed(subtitle, video ?? undefined, taskId)),
);
db.function("log_pattern", { deterministic: true }, logPattern);

// --- Schema: Jobs ---

db.exec(`
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    srt_path TEXT NOT NULL,
    output_path TEXT NOT NULL,
    video_path TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    priority INTEGER NOT NULL DEFAULT 0,
    force INTEGER NOT NULL DEFAULT 0,
    total_cues INTEGER DEFAULT 0,
    completed_cues INTEGER DEFAULT 0,
    error TEXT,
    analysis_context TEXT,
    duration_seconds REAL,
    started_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(srt_path, task_id)
  )
`);

// Schema migration for existing DBs
const jobColumns = db.prepare("PRAGMA table_info(jobs)").all() as Array<{
  name: string;
}>;
if (!jobColumns.some((c) => c.name === "analysis_context")) {
  db.exec("ALTER TABLE jobs ADD COLUMN analysis_context TEXT");
}
if (!jobColumns.some((c) => c.name === "analysis_work_key")) {
  db.exec("ALTER TABLE jobs ADD COLUMN analysis_work_key TEXT");
}
if (!jobColumns.some((c) => c.name === "used_connections")) {
  db.exec("ALTER TABLE jobs ADD COLUMN used_connections TEXT");
}
// Token/cost tracking — accumulated per job as the LLM reports usage.
if (!jobColumns.some((c) => c.name === "input_tokens")) {
  db.exec("ALTER TABLE jobs ADD COLUMN input_tokens INTEGER DEFAULT 0");
}
if (!jobColumns.some((c) => c.name === "output_tokens")) {
  db.exec("ALTER TABLE jobs ADD COLUMN output_tokens INTEGER DEFAULT 0");
}
// When the job was claimed. updated_at moves on every progress write, so it
// cannot serve as a start time — without this there is no elapsed to project an
// ETA from.
if (!jobColumns.some((c) => c.name === "started_at")) {
  db.exec("ALTER TABLE jobs ADD COLUMN started_at TEXT");
}

// Keep the writer's claim through retries, stops, and force resets. Jobs that
// skip an output already on disk do not acquire a writer's claim.
if (!jobColumns.some((c) => c.name === "output_claim")) {
  db.transaction(() => {
    db.exec("ALTER TABLE jobs ADD COLUMN output_claim TEXT");
    db.exec("CREATE UNIQUE INDEX idx_jobs_output_claim ON jobs (output_claim) WHERE output_claim IS NOT NULL");
    const saved = db
      .prepare("SELECT id, output_path FROM jobs WHERE status = 'done' ORDER BY updated_at DESC, id DESC")
      .all() as Array<{ id: number; output_path: string }>;
    const claim = db.prepare("UPDATE OR IGNORE jobs SET output_claim = ? WHERE id = ?");
    for (const job of saved) claim.run(caseKey(job.output_path), job.id);
  })();
}

db.exec(`
  CREATE TABLE IF NOT EXISTS translation_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    folder TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('folder', 'subfolders')),
    task_id INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'paused', 'cancelled', 'done')),
    total INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  )
`);
if (!jobColumns.some((c) => c.name === "batch_id")) {
  db.exec("ALTER TABLE jobs ADD COLUMN batch_id INTEGER REFERENCES translation_batches(id) ON DELETE SET NULL");
}
if (!jobColumns.some((c) => c.name === "source_track")) {
  db.exec("ALTER TABLE jobs ADD COLUMN source_track INTEGER");
}
db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_batch ON jobs (batch_id, status) WHERE batch_id IS NOT NULL");

export const AUTOMATIC_PRIORITY = 0;
export const BATCH_PRIORITY = -1;

// Queue workers claim pending jobs by status/priority rather than materializing
// the full pending table on every poll.
db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_pending_priority ON jobs (status, priority DESC, created_at ASC, id ASC)");
// The dashboard list sorts every job by priority/recency; the status-leading
// index above cannot serve that ordering, so it would be a full scan plus a
// temporary b-tree per request.
db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_list_order ON jobs (priority DESC, created_at DESC, id DESC)");

// --- Schema: Logs ---

db.exec(`
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    level TEXT NOT NULL,
    category TEXT NOT NULL,
    message TEXT NOT NULL,
    job_id INTEGER,
    meta TEXT
  )
`);
// The logs view filters by job id most often (open-logs from a job row);
// without this it reverse-scans the whole append-only table.
db.exec("CREATE INDEX IF NOT EXISTS idx_logs_job_id ON logs (job_id, id)");
db.exec("CREATE INDEX IF NOT EXISTS idx_logs_level ON logs (level, id)");

// --- Schema: Folder settings ---

db.exec(`
  CREATE TABLE IF NOT EXISTS folder_settings (
    path TEXT PRIMARY KEY,
    automation TEXT NOT NULL CHECK (automation IN ('inherit', 'new_only', 'manual')),
    new_only_since TEXT,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('inherit', 'any', 'language')),
    source_language TEXT,
    other_languages INTEGER NOT NULL DEFAULT 0,
    no_subtitle TEXT NOT NULL CHECK (no_subtitle IN ('inherit', 'ask', 'transcribe', 'transcribe_and_translate')),
    extra_task_ids TEXT NOT NULL DEFAULT '[]',
    without_video TEXT NOT NULL CHECK (without_video IN ('inherit', 'on', 'off')),
    CHECK ((automation = 'new_only') = (new_only_since IS NOT NULL)),
    CHECK ((source_kind = 'language') = (source_language IS NOT NULL))
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS folder_baseline (
    folder TEXT NOT NULL REFERENCES folder_settings (path) ON DELETE CASCADE,
    path_key TEXT NOT NULL,
    PRIMARY KEY (folder, path_key)
  ) WITHOUT ROWID
`);
db.exec("CREATE TABLE IF NOT EXISTS seen_top_folders (name TEXT PRIMARY KEY, seen_at TEXT NOT NULL)");

// Wire up logger
setLogDb(db);

// Jobs the previous process left translating go back to pending. Their next run
// reports the cues it kept, so their progress count goes back to zero until then.
export function resetInterruptedJobs(): number {
  return db
    .prepare(
      "UPDATE jobs SET status = 'pending', completed_cues = 0, updated_at = datetime('now') WHERE status = 'translating'",
    )
    .run().changes;
}

// --- Row types (src/shared/jobs.ts: the client reads the same shapes) ---

export type { JobRow, LogRow };

// --- Jobs ---

export function createJob(job: {
  task_id: number;
  srt_path: string;
  output_path: string;
  video_path: string | null;
  status?: string;
  batch_id?: number;
  source_track?: number | null;
}) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO jobs (task_id, srt_path, output_path, video_path, status, batch_id, priority, source_track)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      job.task_id,
      job.srt_path,
      job.output_path,
      job.video_path,
      job.status || "pending",
      job.batch_id ?? null,
      job.batch_id === undefined ? AUTOMATIC_PRIORITY : BATCH_PRIORITY,
      job.source_track ?? null,
    );
}

export function updateJob(
  id: number,
  updates: Partial<{
    status: string;
    total_cues: number;
    completed_cues: number;
    error: string | null;
    analysis_context: string | null;
    analysis_work_key: string | null;
    used_connections: string | null;
    duration_seconds: number;
    force: number;
    input_tokens: number;
    output_tokens: number;
    output_path: string;
  }>,
) {
  const sets: string[] = ["updated_at = datetime('now')"];
  const vals: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(updates)) {
    if (v !== undefined) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
  }
  vals.push(id);
  db.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
}

/**
 * Increment a job's accumulated token usage. Called per LLM call as usage is
 * reported, so the totals build up while the job runs. Deltas are coerced to
 * finite non-negative integers; a no-op when both are zero.
 */
export function addJobUsage(id: number, inputDelta: number, outputDelta: number) {
  const inDelta = Number.isFinite(inputDelta) ? Math.max(0, Math.trunc(inputDelta)) : 0;
  const outDelta = Number.isFinite(outputDelta) ? Math.max(0, Math.trunc(outputDelta)) : 0;
  if (inDelta === 0 && outDelta === 0) return;
  db.prepare(
    "UPDATE jobs SET input_tokens = COALESCE(input_tokens, 0) + ?, output_tokens = COALESCE(output_tokens, 0) + ? WHERE id = ?",
  ).run(inDelta, outDelta, id);
}

export function getJobs(status?: string): JobRow[] {
  if (status) {
    return db
      .prepare(`SELECT * FROM jobs WHERE status = ? ORDER BY priority DESC, created_at ASC`)
      .all(status) as JobRow[];
  }
  return db.prepare(`SELECT * FROM jobs ORDER BY priority DESC, created_at DESC`).all() as JobRow[];
}

/** The dashboard list: every column except analysis_context, which is a
 *  KB-scale blob only the preview endpoint reads. Shipping it for every row
 *  of every poll inflated the payload for nothing. */
const JOB_LIST_COLUMNS =
  "id, task_id, srt_path, output_path, video_path, status, priority, force, total_cues, completed_cues, error, duration_seconds, started_at, created_at, updated_at, input_tokens, output_tokens, used_connections, batch_id";

export function getJobsForList(): JobRow[] {
  return db.prepare(`SELECT ${JOB_LIST_COLUMNS} FROM jobs ORDER BY priority DESC, created_at DESC`).all() as JobRow[];
}

/** One row per (source subtitle, task) with its job state, for the scanner to
 *  match against in memory instead of one query per subtitle per task. */
export function listJobTaskStatuses(): Array<{
  id: number;
  srt_path: string;
  output_path: string;
  task_id: number;
  status: string;
  owns_output: number;
}> {
  return db
    .prepare("SELECT id, srt_path, output_path, task_id, status, output_claim IS NOT NULL AS owns_output FROM jobs")
    .all() as Array<{
    id: number;
    srt_path: string;
    output_path: string;
    task_id: number;
    status: string;
    owns_output: number;
  }>;
}

export function getJobOutputOwner(outputPath: string): { id: number; status: string } | undefined {
  return db.prepare("SELECT id, status FROM jobs WHERE output_claim = ?").get(caseKey(outputPath)) as
    | { id: number; status: string }
    | undefined;
}

/** Reserve the resolved destination before starting translation or touching its files. */
export function claimJobOutput(id: number, outputPath: string): boolean {
  return (
    db
      .prepare("UPDATE OR IGNORE jobs SET output_path = ?, output_claim = ? WHERE id = ? AND status = 'translating'")
      .run(outputPath, caseKey(outputPath), id).changes === 1
  );
}

/** A job that has not finished and would write `outputPath`, other than `exceptId`. */
export function findUnfinishedJobForOutput(outputPath: string, exceptId: number | null): { id: number } | undefined {
  const key = caseKey(outputPath);
  const jobs = db
    .prepare("SELECT id, output_path FROM jobs WHERE status NOT IN ('done', 'skipped') AND id != ?")
    .iterate(exceptId ?? -1) as Iterable<{ id: number; output_path: string }>;
  for (const job of jobs) {
    if (caseKey(job.output_path) === key) return { id: job.id };
  }
  return undefined;
}

/** The job for one (source subtitle, task) pair, which the jobs table keeps unique. */
export function findJobForTask(
  srtPath: string,
  taskId: number,
): { id: number; task_id: number; status: string } | undefined {
  return db.prepare("SELECT id, task_id, status FROM jobs WHERE srt_path = ? AND task_id = ?").get(srtPath, taskId) as
    | { id: number; task_id: number; status: string }
    | undefined;
}

/** srt_path and status only — folder counts never need the other columns. */
export function listJobPathsAndStatuses(): Array<{ srt_path: string; status: string; batch_id: number | null }> {
  return db.prepare("SELECT srt_path, status, batch_id FROM jobs").all() as Array<{
    srt_path: string;
    status: string;
    batch_id: number | null;
  }>;
}

const NOT_PAUSED =
  " AND (batch_id IS NULL OR batch_id NOT IN (SELECT id FROM translation_batches WHERE state = 'paused'))";

function claimableFilter(): string {
  const review = hasAutomaticTranslationRestrictions()
    ? " AND review_allows_translation(srt_path, video_path, task_id)"
    : "";
  return `${review}${NOT_PAUSED}`;
}

export function countPendingJobs(ids?: Set<number> | null): number {
  const claimable = claimableFilter();
  if (!ids || ids.size === 0) {
    return (
      db.prepare(`SELECT COUNT(*) AS count FROM jobs WHERE status = 'pending'${claimable}`).get() as { count: number }
    ).count;
  }
  const values = Array.from(ids);
  const placeholders = values.map(() => "?").join(",");
  return (
    db
      .prepare(`SELECT COUNT(*) AS count FROM jobs WHERE status = 'pending'${claimable} AND id IN (${placeholders})`)
      .get(...values) as { count: number }
  ).count;
}

export function claimPendingJob(ids?: Set<number> | null): JobRow | null {
  const values = ids && ids.size > 0 ? Array.from(ids) : [];
  const filter = values.length > 0 ? ` AND id IN (${values.map(() => "?").join(",")})` : "";
  // The Queue view lists jobs in this order (src/shared/queue-order.ts); routes/run-next.test.ts keeps the two in step.
  const select = db.prepare(
    `SELECT * FROM jobs WHERE status = 'pending'${claimableFilter()}${filter} ORDER BY priority DESC, created_at ASC, id ASC LIMIT 1`,
  );
  const claim = db.prepare(
    "UPDATE jobs SET status = 'translating', error = NULL, used_connections = NULL, input_tokens = 0, output_tokens = 0, started_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status = 'pending'",
  );
  return db.transaction(() => {
    const job = select.get(...values) as JobRow | undefined;
    if (!job || claim.run(job.id).changes !== 1) return null;
    return job;
  })();
}

/** Jobs translating `srtPath` that have not settled yet: pending or translating. */
export function countOpenJobsForSubtitle(srtPath: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS count FROM jobs WHERE srt_path = ? AND status IN ('pending', 'translating')")
      .get(srtPath) as { count: number }
  ).count;
}

export function getJob(id: number): JobRow | undefined {
  return db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as JobRow | undefined;
}

export function getJobBySrtAndTask(srtPath: string, taskId: number): JobRow | undefined {
  return db.prepare("SELECT * FROM jobs WHERE srt_path = ? AND task_id = ?").get(srtPath, taskId) as JobRow | undefined;
}

// The single-job variants return the affected row count (0 or 1) like the batch
// ones. A translating job is refused: handing it back to the queue lets a second
// worker claim it while the first still runs, and both then write the same .part.
/** Return a job to pending; `outputPath` re-targets it when its task's naming changed since it was created. */
export function resetJob(id: number, outputPath?: string): number {
  return db
    .prepare(
      `UPDATE jobs SET status = 'pending', completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL,
       output_path = COALESCE(?, output_path),
       output_claim = CASE WHEN ? IS NULL OR output_claim = ? THEN output_claim END,
       updated_at = datetime('now') WHERE id = ? AND status != 'translating'`,
    )
    .run(outputPath ?? null, outputPath ?? null, outputPath === undefined ? null : caseKey(outputPath), id).changes;
}

export function retryJobInBatch(id: number, batchId: number): number {
  return db
    .prepare(
      `UPDATE jobs SET status = 'pending', batch_id = ?, priority = ?, completed_cues = 0, error = NULL,
       duration_seconds = NULL, used_connections = NULL, updated_at = datetime('now') WHERE id = ? AND status = 'error'`,
    )
    .run(batchId, BATCH_PRIORITY, id).changes;
}

export function resetJobs(ids: number[]) {
  const cleanIds = Array.from(new Set(ids.filter((id) => Number.isInteger(id) && id > 0)));
  if (cleanIds.length === 0) return 0;

  const stmt = db.prepare(
    "UPDATE jobs SET status = 'pending', completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL, updated_at = datetime('now') WHERE id = ? AND status = 'error'",
  );
  let updated = 0;
  const tx = db.transaction(() => {
    for (const id of cleanIds) updated += stmt.run(id).changes;
  });
  tx();
  return updated;
}

export function forceJob(id: number): number {
  return db
    .prepare(
      "UPDATE jobs SET status = 'pending', force = 1, analysis_work_key = NULL, completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL, updated_at = datetime('now') WHERE id = ? AND status != 'translating'",
    )
    .run(id).changes;
}

export function forceJobs(ids: number[]) {
  const cleanIds = Array.from(new Set(ids.filter((id) => Number.isInteger(id) && id > 0)));
  if (cleanIds.length === 0) return 0;

  const stmt = db.prepare(
    "UPDATE jobs SET status = 'pending', force = 1, analysis_work_key = NULL, completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL, updated_at = datetime('now') WHERE id = ? AND status IN ('done', 'skipped')",
  );
  let updated = 0;
  const tx = db.transaction(() => {
    for (const id of cleanIds) updated += stmt.run(id).changes;
  });
  tx();
  return updated;
}

export function forceAllJobs() {
  db.prepare(
    "UPDATE jobs SET status = 'pending', force = 1, analysis_work_key = NULL, completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL, updated_at = datetime('now') WHERE status IN ('done', 'skipped')",
  ).run();
}

/**
 * Move pending jobs to the front of the queue, the first id first, in one
 * transaction. A batch job moves ahead of automatic jobs too. Returns how many
 * moved; ids that are not pending are left alone.
 */
export function runNextJobs(ids: number[]): number {
  const pending = db.prepare("SELECT id FROM jobs WHERE id = ? AND status = 'pending'");
  const top = db.prepare("SELECT MAX(priority) AS m FROM jobs WHERE status = 'pending'");
  const setPriority = db.prepare("UPDATE jobs SET priority = ?, updated_at = datetime('now') WHERE id = ?");
  return db.transaction(() => {
    const moving = ids.filter((id) => pending.get(id) !== undefined);
    const { m } = top.get() as { m: number | null };
    const base = Math.max(m ?? AUTOMATIC_PRIORITY, AUTOMATIC_PRIORITY);
    for (const [i, id] of moving.entries()) setPriority.run(base + moving.length - i, id);
    return moving.length;
  })();
}

export function unpinJob(id: number) {
  db.prepare(
    "UPDATE jobs SET priority = CASE WHEN batch_id IS NULL THEN ? ELSE ? END, updated_at = datetime('now') WHERE id = ?",
  ).run(AUTOMATIC_PRIORITY, BATCH_PRIORITY, id);
}

export function deleteJob(id: number): number {
  return db.prepare("DELETE FROM jobs WHERE id = ? AND status != 'translating'").run(id).changes;
}

export function deleteJobs(ids: number[]) {
  const cleanIds = Array.from(new Set(ids.filter((id) => Number.isInteger(id) && id > 0)));
  if (cleanIds.length === 0) return 0;

  const stmt = db.prepare("DELETE FROM jobs WHERE id = ? AND status = 'pending'");
  let deleted = 0;
  const tx = db.transaction(() => {
    for (const id of cleanIds) {
      deleted += stmt.run(id).changes;
    }
  });
  tx();
  return deleted;
}

// Pending and translating jobs stay: a worker may hold one, and deleting its
// row would hide work that is still running.
export function clearFinishedJobs(ids?: readonly number[]): number {
  if (ids === undefined) {
    return db.prepare("DELETE FROM jobs WHERE status IN ('done', 'skipped', 'error')").run().changes;
  }
  // Only these jobs (one Library folder's), and still only the finished ones.
  const stmt = db.prepare("DELETE FROM jobs WHERE id = ? AND status IN ('done', 'skipped', 'error')");
  let cleared = 0;
  db.transaction(() => {
    for (const id of new Set(ids)) if (Number.isInteger(id) && id > 0) cleared += stmt.run(id).changes;
  })();
  return cleared;
}

export function getPendingJobOutputsForTask(taskId: number): string[] {
  const rows = db.prepare("SELECT output_path FROM jobs WHERE task_id = ? AND status = 'pending'").all(taskId);
  return (rows as { output_path: string }[]).map((row) => row.output_path);
}

export function deletePendingJobsForTask(taskId: number): number {
  return db.prepare("DELETE FROM jobs WHERE task_id = ? AND status = 'pending'").run(taskId).changes;
}

// --- Logs ---

export function getLogs(opts?: {
  level?: string;
  category?: string;
  jobId?: number;
  /** ISO bounds, `from` inclusive and `to` exclusive. */
  from?: string;
  to?: string;
  /** A masked message, as GET /api/logs/summary reports its problems. */
  pattern?: string;
  limit?: number;
  offset?: number;
}): LogRow[] {
  let sql = "SELECT * FROM logs WHERE 1=1";
  const vals: (string | number)[] = [];

  if (opts?.level) {
    sql += " AND level = ?";
    vals.push(opts.level);
  }
  if (opts?.category) {
    sql += " AND category = ?";
    vals.push(opts.category);
  }
  if (typeof opts?.jobId === "number" && Number.isFinite(opts.jobId)) {
    sql += " AND job_id = ?";
    vals.push(opts.jobId);
  }

  if (opts?.from) {
    sql += " AND timestamp >= ?";
    vals.push(opts.from);
  }
  if (opts?.to) {
    sql += " AND timestamp < ?";
    vals.push(opts.to);
  }
  if (opts?.pattern) {
    sql += " AND log_pattern(message) = ?";
    vals.push(opts.pattern);
  }

  sql += " ORDER BY id DESC";

  if (opts?.limit) {
    sql += " LIMIT ?";
    vals.push(opts.limit);
  }
  if (opts?.offset) {
    sql += " OFFSET ?";
    vals.push(opts.offset);
  }

  return db.prepare(sql).all(...vals) as LogRow[];
}

export function clearLogs() {
  db.prepare("DELETE FROM logs").run();
}

// The logs table only ever grows otherwise. A month covers any job the user
// still asks about; the row cap bounds a noisy month (a looping error).
export const LOG_RETENTION_DAYS = 30;
export const LOG_MAX_ROWS = 50_000;
const LOG_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** Deletes logs older than `maxAgeDays` and all but the newest `maxRows`; returns how many went. */
export function pruneLogs({
  now = Date.now(),
  maxAgeDays = LOG_RETENTION_DAYS,
  maxRows = LOG_MAX_ROWS,
}: {
  now?: number;
  maxAgeDays?: number;
  maxRows?: number;
} = {}): number {
  const cutoff = new Date(now - maxAgeDays * 24 * 60 * 60 * 1000).toISOString();
  const byAge = db.prepare("DELETE FROM logs WHERE timestamp < ?").run(cutoff).changes;
  const byCount = db
    .prepare("DELETE FROM logs WHERE id <= (SELECT id FROM logs ORDER BY id DESC LIMIT 1 OFFSET ?)")
    .run(maxRows).changes;
  return byAge + byCount;
}

function pruneLogsSafely(): void {
  try {
    pruneLogs();
  } catch (e) {
    console.error("[Logs] Pruning old logs failed:", e);
  }
}

pruneLogsSafely();
setInterval(pruneLogsSafely, LOG_PRUNE_INTERVAL_MS).unref();

export default db;
