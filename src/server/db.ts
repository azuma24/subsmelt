import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { logger, setLogDb } from "./logger.js";
import type { JobRow, LogRow } from "../shared/jobs.js";
import type { ActiveReviewMode } from "../shared/review.js";
import { logPattern } from "./log-pattern.js";
import { caseKey } from "./media-paths.js";
import { PLAYLISTS_TABLE_SQL } from "./youtube/playlists-table.js";
import { RESTORED_TASK_TRIGGERS_SQL } from "./restored-task-triggers.js";

const DATA_DIR = process.env.DATA_DIR || "./data";
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, "subsmelt.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.function("log_pattern", { deterministic: true }, logPattern);

// --- Schema: Translation tasks and followed playlists ---

db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_lang TEXT NOT NULL,
    target_lang TEXT NOT NULL,
    output_pattern TEXT NOT NULL,
    lang_code TEXT NOT NULL,
    former_lang_codes TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    restored INTEGER NOT NULL DEFAULT 0 CHECK (restored IN (0, 1)),
    prompt_override TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  ${PLAYLISTS_TABLE_SQL};
  CREATE TABLE IF NOT EXISTS youtube_playlist_tasks (
    playlist_id TEXT NOT NULL REFERENCES youtube_playlists (id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (playlist_id, task_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_youtube_playlist_tasks_task ON youtube_playlist_tasks (task_id);
  CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
`);

// --- Schema: Subtitle tracks inside videos ---
// embedded_probes is a cache: losing a row costs one read of its video. A video has one row in
// embedded_extractions, and asking for more of its tracks adds to it; a finished row is deleted,
// while one with failed tracks stays so that scans do not try the same track forever.
db.exec(`
  CREATE TABLE IF NOT EXISTS embedded_probes (
    path TEXT PRIMARY KEY,
    stamp TEXT NOT NULL,
    tracks TEXT,
    clean INTEGER NOT NULL DEFAULT 1 CHECK (clean IN (0, 1)),
    sampled INTEGER NOT NULL DEFAULT 0 CHECK (sampled IN (0, 1)),
    checked_at TEXT NOT NULL DEFAULT (datetime('now'))
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS extracted_subtitles (
    path TEXT PRIMARY KEY,
    video_path TEXT NOT NULL,
    track_index INTEGER NOT NULL,
    codec TEXT NOT NULL,
    language TEXT,
    title TEXT,
    stamp TEXT NOT NULL,
    extracted_at TEXT NOT NULL DEFAULT (datetime('now'))
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_extracted_subtitles_video ON extracted_subtitles (video_path);
  CREATE TABLE IF NOT EXISTS embedded_extractions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_path TEXT NOT NULL UNIQUE,
    stamp TEXT NOT NULL,
    tracks TEXT NOT NULL,
    failed TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'error')),
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_embedded_extractions_state ON embedded_extractions (state, id);
`);

// --- Schema: Jobs ---

/** The jobs table as this version creates it. migrate-list-tables.ts rebuilds an older one into this shape. */
export function jobsTableSql(name: string): string {
  return `
  CREATE TABLE ${name} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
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
    analysis_work_key TEXT,
    used_connections TEXT,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    output_claim TEXT,
    batch_id INTEGER REFERENCES translation_batches (id) ON DELETE SET NULL,
    source_track INTEGER,
    kept_source_lines INTEGER,
    untranslated_lines INTEGER,
    transcript_cleanup TEXT,
    review_pass TEXT,
    requested_review TEXT,
    quality_flagged INTEGER,
    quality_fixable INTEGER,
    source_digest TEXT,
    UNIQUE(srt_path, task_id)
  )`;
}

/** The translation batches table as this version creates it. */
export function translationBatchesTableSql(name: string): string {
  return `
  CREATE TABLE ${name} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    folder TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('folder', 'subfolders')),
    task_id INTEGER NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'paused', 'cancelled', 'done')),
    total INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  )`;
}

const tableExists = (name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
if (!tableExists("translation_batches")) db.exec(translationBatchesTableSql("translation_batches"));
if (!tableExists("jobs")) {
  db.exec(jobsTableSql("jobs"));
  db.exec("CREATE UNIQUE INDEX idx_jobs_output_claim ON jobs (output_claim) WHERE output_claim IS NOT NULL");
}

db.exec(RESTORED_TASK_TRIGGERS_SQL);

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

if (!jobColumns.some((c) => c.name === "batch_id")) {
  db.exec("ALTER TABLE jobs ADD COLUMN batch_id INTEGER REFERENCES translation_batches(id) ON DELETE SET NULL");
}
if (!jobColumns.some((c) => c.name === "source_track")) {
  db.exec("ALTER TABLE jobs ADD COLUMN source_track INTEGER");
}
// Lines of a finished job that do not read as translated (see TranslationReport).
if (!jobColumns.some((c) => c.name === "kept_source_lines")) {
  db.exec("ALTER TABLE jobs ADD COLUMN kept_source_lines INTEGER");
}
if (!jobColumns.some((c) => c.name === "untranslated_lines")) {
  db.exec("ALTER TABLE jobs ADD COLUMN untranslated_lines INTEGER");
}
if (!jobColumns.some((c) => c.name === "transcript_cleanup")) {
  db.exec("ALTER TABLE jobs ADD COLUMN transcript_cleanup TEXT");
}
if (!jobColumns.some((c) => c.name === "review_pass")) {
  db.exec("ALTER TABLE jobs ADD COLUMN review_pass TEXT");
}
// The mode Review now asked for: the queue reviews the finished output instead of translating.
if (!jobColumns.some((c) => c.name === "requested_review")) {
  db.exec("ALTER TABLE jobs ADD COLUMN requested_review TEXT");
}
if (!jobColumns.some((c) => c.name === "source_digest")) {
  db.exec("ALTER TABLE jobs ADD COLUMN source_digest TEXT");
}
// The finished output's quality flags as last counted, for the Library to show without reading every file.
for (const column of ["quality_flagged", "quality_fixable"]) {
  if (!jobColumns.some((c) => c.name === column)) db.exec(`ALTER TABLE jobs ADD COLUMN ${column} INTEGER`);
}
db.exec(`CREATE TABLE IF NOT EXISTS job_review_flags (
  job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE, cue_index INTEGER NOT NULL,
  issue TEXT NOT NULL, note TEXT NOT NULL, suggestion TEXT, translation TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0 CHECK (applied IN (0, 1)),
  dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0, 1)), PRIMARY KEY (job_id, cue_index)
) WITHOUT ROWID`);
const flagColumns = db.prepare("PRAGMA table_info(job_review_flags)").all() as Array<{ name: string }>;
if (!flagColumns.some((c) => c.name === "dismissed")) {
  db.exec("ALTER TABLE job_review_flags ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0, 1))");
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

// A folder's own choice of each translation extra; a record saved before these existed inherits them.
const FOLDER_QUALITY_COLUMNS = [
  "transcript_cleanup TEXT NOT NULL DEFAULT 'inherit' CHECK (transcript_cleanup IN ('inherit', 'on', 'off'))",
  "quality_checks TEXT NOT NULL DEFAULT 'inherit' CHECK (quality_checks IN ('inherit', 'on', 'off'))",
  "review_pass TEXT NOT NULL DEFAULT 'inherit' CHECK (review_pass IN ('inherit', 'off', 'flag', 'fix'))",
];

db.exec(`
  CREATE TABLE IF NOT EXISTS folder_settings (
    path TEXT PRIMARY KEY,
    automation TEXT NOT NULL CHECK (automation IN ('inherit', 'new_only', 'manual')),
    new_only_since TEXT,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('inherit', 'any', 'language')),
    source_language TEXT,
    other_languages INTEGER NOT NULL DEFAULT 0,
    no_subtitle TEXT NOT NULL CHECK (no_subtitle IN ('inherit', 'ask', 'transcribe', 'transcribe_and_translate')),
    without_video TEXT NOT NULL CHECK (without_video IN ('inherit', 'on', 'off')),
    ${FOLDER_QUALITY_COLUMNS.join(",\n    ")},
    CHECK ((automation = 'new_only') = (new_only_since IS NOT NULL)),
    CHECK ((source_kind = 'language') = (source_language IS NOT NULL))
  )
`);
const folderColumns = db.prepare("PRAGMA table_info(folder_settings)").all() as Array<{ name: string }>;
const folderColumnNames = new Set(folderColumns.map((c) => c.name));
for (const column of FOLDER_QUALITY_COLUMNS) {
  if (!folderColumnNames.has(column.split(" ")[0])) db.exec(`ALTER TABLE folder_settings ADD COLUMN ${column}`);
}
db.exec(`
  CREATE TABLE IF NOT EXISTS folder_baseline (
    folder TEXT NOT NULL REFERENCES folder_settings (path) ON DELETE CASCADE,
    path_key TEXT NOT NULL,
    PRIMARY KEY (folder, path_key)
  ) WITHOUT ROWID
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS folder_tasks (
    folder TEXT NOT NULL REFERENCES folder_settings (path) ON DELETE CASCADE,
    task_id INTEGER NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    PRIMARY KEY (folder, task_id)
  ) WITHOUT ROWID
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_folder_tasks_task ON folder_tasks (task_id)");
db.exec("CREATE TABLE IF NOT EXISTS seen_top_folders (name TEXT PRIMARY KEY, seen_at TEXT NOT NULL)");

// Wire up logger
setLogDb(db);

/**
 * Takes a job a worker held back to where the queue finds it again. A
 * translation goes back to pending: its next run reports the cues it kept, so
 * its progress count is zero until then. A review asked for by hand goes back
 * to its finished job, which still asks for it.
 */
const BACK_TO_QUEUE = `UPDATE jobs SET
  status = CASE WHEN requested_review IS NULL THEN 'pending' ELSE 'done' END,
  completed_cues = CASE WHEN requested_review IS NULL THEN 0 ELSE total_cues END,
  error = NULL, updated_at = datetime('now') WHERE status = 'translating'`;

/** Jobs the previous process left running wait for the queue again. */
export function resetInterruptedJobs(): number {
  return db.prepare(BACK_TO_QUEUE).run().changes;
}

/** Sends one running job back to wait; a job that is not running stays as it is. */
export function returnJobToQueue(id: number): number {
  return db.prepare(`${BACK_TO_QUEUE} AND id = ?`).run(id).changes;
}

// --- Row types (src/shared/jobs.ts: the client reads the same shapes) ---

export type { JobRow, LogRow };

/**
 * The state of a job's translation, as translationStatus (src/shared/jobs.ts)
 * gives it: done while a review asked for by hand holds the row. For the
 * queries that tell scans and translate requests what each file's job is.
 */
const TRANSLATION_STATUS = "CASE WHEN requested_review IS NOT NULL THEN 'done' ELSE status END AS status";

// --- Jobs ---

export function createJob(job: {
  task_id: number;
  srt_path: string;
  output_path: string;
  video_path: string | null;
  status?: string;
  batch_id?: number;
  source_track?: number | null;
}): Database.RunResult {
  try {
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
  } catch (error) {
    const code = (error as { code?: string }).code;
    // Work that read its task before an await (a YouTube download, a scan) can outlive the task.
    if (code === "SQLITE_CONSTRAINT_FOREIGNKEY")
      logger.warn(
        "queue",
        `Skipped translating ${path.basename(job.srt_path)}: task #${job.task_id} was deleted while it was being queued`,
      );
    else if (code === "SQLITE_CONSTRAINT_TRIGGER")
      logger.warn(
        "queue",
        `Skipped translating ${path.basename(job.srt_path)}: task #${job.task_id} was restored without its language. Edit it under Languages first`,
      );
    else throw error;
    return { changes: 0, lastInsertRowid: 0 };
  }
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
    source_digest: string | null;
    used_connections: string | null;
    kept_source_lines: number;
    untranslated_lines: number;
    transcript_cleanup: string;
    review_pass: string | null;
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
  "id, task_id, srt_path, output_path, video_path, status, priority, force, total_cues, completed_cues, error, duration_seconds, started_at, created_at, updated_at, input_tokens, output_tokens, used_connections, kept_source_lines, untranslated_lines, transcript_cleanup, review_pass, requested_review, quality_flagged, quality_fixable, batch_id";

/** Review flags neither applied nor dismissed, as isOpenReviewFlag (src/shared/review.ts) has them. */
const OPEN_REVIEW_FLAGS =
  "(SELECT COUNT(*) FROM job_review_flags AS flag WHERE flag.job_id = jobs.id AND flag.applied = 0 AND flag.dismissed = 0)";

export type JobListRow = JobRow & { open_review_flags: number };

/** Every job as the dashboard lists it, or only job `id`. */
export function getJobsForList(id?: number): JobListRow[] {
  const only = id === undefined ? [] : [id];
  return db
    .prepare(
      `SELECT ${JOB_LIST_COLUMNS}, ${OPEN_REVIEW_FLAGS} AS open_review_flags FROM jobs${only.length > 0 ? " WHERE id = ?" : ""} ORDER BY priority DESC, created_at DESC`,
    )
    .all(...only) as JobListRow[];
}

export interface JobTaskStatus {
  id: number;
  srt_path: string;
  output_path: string;
  task_id: number;
  status: string;
  owns_output: number;
  updated_at: string | null;
  source_track: number | null;
}

/** One row per (source subtitle, task) with its job state, for the scanner to
 *  match against in memory instead of one query per subtitle per task. */
export function listJobTaskStatuses(): JobTaskStatus[] {
  return db
    .prepare(
      `SELECT id, srt_path, output_path, task_id, ${TRANSLATION_STATUS}, output_claim IS NOT NULL AS owns_output, updated_at, source_track FROM jobs`,
    )
    .all() as JobTaskStatus[];
}

export function getJobOutputOwner(outputPath: string): { id: number; status: string } | undefined {
  return db.prepare("SELECT id, status FROM jobs WHERE output_claim = ?").get(caseKey(outputPath)) as
    | { id: number; status: string }
    | undefined;
}

/** The done, skipped and failed jobs that hold an output path: the one that claimed it, and failed ones that would write it. */
export function listOverJobsForOutput(outputPath: string): JobTaskStatus[] {
  const key = caseKey(outputPath);
  const jobs = db
    .prepare(
      `SELECT id, srt_path, output_path, task_id, status, output_claim IS NOT NULL AS owns_output, updated_at, source_track
       FROM jobs WHERE (output_claim = ? AND status IN ('done', 'skipped')) OR status = 'error'`,
    )
    .all(key) as JobTaskStatus[];
  return jobs.filter((job) => caseKey(job.output_path) === key);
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
  return db
    .prepare(`SELECT id, task_id, ${TRANSLATION_STATUS} FROM jobs WHERE srt_path = ? AND task_id = ?`)
    .get(srtPath, taskId) as { id: number; task_id: number; status: string } | undefined;
}

/**
 * Now on the clock of the jobs' `updated_at`, to the millisecond, so the two
 * compare as strings and a job changed earlier in the same second sorts first.
 */
export function databaseNow(): string {
  return db.prepare("SELECT strftime('%Y-%m-%d %H:%M:%f', 'now')").pluck().get() as string;
}

/** Paths and status only: folder counts and row dates never need the other columns. */
export function listJobPathsAndStatuses(): Array<{
  srt_path: string;
  output_path: string;
  video_path: string | null;
  status: string;
  batch_id: number | null;
}> {
  return db
    .prepare(`SELECT srt_path, output_path, video_path, ${TRANSLATION_STATUS}, batch_id FROM jobs`)
    .all() as Array<{
    srt_path: string;
    output_path: string;
    video_path: string | null;
    status: string;
    batch_id: number | null;
  }>;
}

const NOT_PAUSED =
  " AND (batch_id IS NULL OR batch_id NOT IN (SELECT id FROM translation_batches WHERE state = 'paused'))";

/**
 * A review asked for by hand that waits for the queue. Its job stays done, so
 * everything that reads status sees the finished translation it is: no pause,
 * cancel, clean-up or rename of waiting translations reaches it. A task
 * restored without its language runs nothing (see restored-task-triggers.ts).
 */
const QUEUED_REVIEW =
  "status = 'done' AND requested_review IS NOT NULL AND task_id NOT IN (SELECT id FROM tasks WHERE restored = 1)";

/** What the queue takes: waiting translations outside a paused folder translation, and queued reviews. */
const QUEUED_WORK = `((status = 'pending'${NOT_PAUSED}) OR (${QUEUED_REVIEW}))`;

/** Waiting translations and queued reviews the queue would take, of `ids` when given. */
export function countPendingJobs(ids?: Set<number> | null): number {
  const values = ids && ids.size > 0 ? Array.from(ids) : [];
  const filter = values.length > 0 ? ` AND id IN (${values.map(() => "?").join(",")})` : "";
  return (
    db.prepare(`SELECT COUNT(*) AS count FROM jobs WHERE ${QUEUED_WORK}${filter}`).get(...values) as { count: number }
  ).count;
}

export function nextPendingJob(ids?: Set<number> | null, held: (job: JobRow) => boolean = () => false): JobRow | null {
  const values = ids && ids.size > 0 ? Array.from(ids) : [];
  const filter = values.length > 0 ? ` AND id IN (${values.map(() => "?").join(",")})` : "";
  // The Library shows each waiting job's place in this order (src/shared/queue-order.ts); routes/run-next.test.ts keeps the two in step.
  const select = db.prepare(
    `SELECT * FROM jobs WHERE ${QUEUED_WORK}${filter} ORDER BY priority DESC, created_at ASC, id ASC LIMIT 1 OFFSET ?`,
  );
  for (let passed = 0; ; passed++) {
    const job = select.get(...values, passed) as JobRow | undefined;
    if (!job || !held(job)) return job ?? null;
  }
}

/** The next waiting jobs that translate a track inside a video, in queue order. */
export function nextTrackJobs(ids: Set<number> | null, limit: number): JobRow[] {
  const values = ids ? Array.from(ids) : [];
  const filter = values.length > 0 ? ` AND id IN (${values.map(() => "?").join(",")})` : "";
  return db
    .prepare(
      `SELECT * FROM jobs WHERE ${QUEUED_WORK}${filter} AND source_track IS NOT NULL
       ORDER BY priority DESC, created_at ASC, id ASC LIMIT ?`,
    )
    .all(...values, limit) as JobRow[];
}

export function claimPendingJob(ids?: Set<number> | null, held?: (job: JobRow) => boolean): JobRow | null {
  const claim = db.prepare(
    "UPDATE jobs SET status = 'translating', error = NULL, used_connections = NULL, kept_source_lines = NULL, untranslated_lines = NULL, transcript_cleanup = NULL, review_pass = NULL, quality_flagged = NULL, quality_fixable = NULL, input_tokens = 0, output_tokens = 0, started_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status = 'pending'",
  );
  // A review of a finished translation keeps what the translation left: its figures, and its last review until this one records its own.
  const claimReview = db.prepare(
    `UPDATE jobs SET status = 'translating', updated_at = datetime('now') WHERE id = ? AND ${QUEUED_REVIEW}`,
  );
  const clearReviewFlags = db.prepare("DELETE FROM job_review_flags WHERE job_id = ?");
  return db.transaction(() => {
    const job = nextPendingJob(ids, held);
    if (!job) return null;
    if (job.requested_review) return claimReview.run(job.id).changes === 1 ? job : null;
    if (claim.run(job.id).changes !== 1) return null;
    clearReviewFlags.run(job.id);
    return job;
  })();
}

/**
 * Queues Review now for a finished job: the queue reviews the translation on
 * disk instead of translating, and the job stays done while it waits. Returns
 * 0 unless the job is done.
 */
export function requestJobReview(id: number, mode: ActiveReviewMode): number {
  return db
    .prepare("UPDATE jobs SET requested_review = ?, updated_at = datetime('now') WHERE id = ? AND status = 'done'")
    .run(mode, id).changes;
}

/** Ends a review of a finished job, however it ended: the job is done, as its translation is, and asks for no review. */
export function endJobReview(id: number): void {
  db.prepare(
    "UPDATE jobs SET status = 'done', requested_review = NULL, completed_cues = total_cues, updated_at = datetime('now') WHERE id = ? AND requested_review IS NOT NULL",
  ).run(id);
}

/** Takes back a review that still waits for the queue. Returns 0 when the job has none waiting. */
export function dropQueuedReview(id: number): number {
  return db
    .prepare(
      "UPDATE jobs SET requested_review = NULL, updated_at = datetime('now') WHERE id = ? AND status = 'done' AND requested_review IS NOT NULL",
    )
    .run(id).changes;
}

/** Jobs translating `srtPath` that have not settled yet: pending or translating. */
export function countOpenJobsForSubtitle(srtPath: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS count FROM jobs WHERE srt_path = ? AND status IN ('pending', 'translating')")
      .get(srtPath) as { count: number }
  ).count;
}

export function isSubtitleTranslating(srtPath: string): boolean {
  return (
    db.prepare("SELECT 1 FROM jobs WHERE srt_path = ? AND status = 'translating' LIMIT 1").get(srtPath) !== undefined
  );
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
      `UPDATE jobs SET status = 'pending', completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL, kept_source_lines = NULL, untranslated_lines = NULL, transcript_cleanup = NULL, review_pass = NULL, requested_review = NULL,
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
       duration_seconds = NULL, used_connections = NULL, kept_source_lines = NULL, untranslated_lines = NULL, transcript_cleanup = NULL, review_pass = NULL, requested_review = NULL, updated_at = datetime('now') WHERE id = ? AND status = 'error'`,
    )
    .run(batchId, BATCH_PRIORITY, id).changes;
}

/** Returns the ids it changed. */
export function resetJobs(ids: number[]): number[] {
  const cleanIds = Array.from(new Set(ids.filter((id) => Number.isInteger(id) && id > 0)));
  if (cleanIds.length === 0) return [];

  const stmt = db.prepare(
    "UPDATE jobs SET status = 'pending', completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL, kept_source_lines = NULL, untranslated_lines = NULL, transcript_cleanup = NULL, review_pass = NULL, requested_review = NULL, updated_at = datetime('now') WHERE id = ? AND status = 'error'",
  );
  const updated: number[] = [];
  const tx = db.transaction(() => {
    for (const id of cleanIds) if (stmt.run(id).changes > 0) updated.push(id);
  });
  tx();
  return updated;
}

/** How many of the jobs in `statuses` belong to a restored task, which keeps them where they are. */
export function countJobsOfRestoredTasks(ids: number[], statuses: readonly string[]): number {
  return db
    .prepare(
      `SELECT COUNT(*) FROM jobs JOIN tasks ON tasks.id = jobs.task_id
       WHERE tasks.restored = 1 AND jobs.id IN (SELECT value FROM json_each(?)) AND jobs.status IN (SELECT value FROM json_each(?))`,
    )
    .pluck()
    .get(JSON.stringify(ids), JSON.stringify(statuses)) as number;
}

export function forceJob(id: number): number {
  return db
    .prepare(
      "UPDATE jobs SET status = 'pending', force = 1, analysis_work_key = NULL, completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL, kept_source_lines = NULL, untranslated_lines = NULL, transcript_cleanup = NULL, review_pass = NULL, requested_review = NULL, updated_at = datetime('now') WHERE id = ? AND status != 'translating'",
    )
    .run(id).changes;
}

/** Returns the ids it changed. */
export function forceJobs(ids: number[]): number[] {
  const cleanIds = Array.from(new Set(ids.filter((id) => Number.isInteger(id) && id > 0)));
  if (cleanIds.length === 0) return [];

  const stmt = db.prepare(
    "UPDATE jobs SET status = 'pending', force = 1, analysis_work_key = NULL, completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL, kept_source_lines = NULL, untranslated_lines = NULL, transcript_cleanup = NULL, review_pass = NULL, requested_review = NULL, updated_at = datetime('now') WHERE id = ? AND status IN ('done', 'skipped')",
  );
  const updated: number[] = [];
  const tx = db.transaction(() => {
    for (const id of cleanIds) if (stmt.run(id).changes > 0) updated.push(id);
  });
  tx();
  return updated;
}

export function forceAllJobs() {
  db.prepare(
    "UPDATE jobs SET status = 'pending', force = 1, analysis_work_key = NULL, completed_cues = 0, error = NULL, duration_seconds = NULL, used_connections = NULL, kept_source_lines = NULL, untranslated_lines = NULL, transcript_cleanup = NULL, review_pass = NULL, requested_review = NULL, updated_at = datetime('now') WHERE status IN ('done', 'skipped')",
  ).run();
}

/**
 * Move pending jobs to the front of the queue, the first id first, in one
 * transaction. A batch job moves ahead of automatic jobs too. Returns the ids
 * that moved; ids that are not pending are left alone.
 */
export function runNextJobs(ids: number[]): number[] {
  const pending = db.prepare("SELECT id FROM jobs WHERE id = ? AND status = 'pending'");
  const top = db.prepare("SELECT MAX(priority) AS m FROM jobs WHERE status = 'pending'");
  const setPriority = db.prepare("UPDATE jobs SET priority = ?, updated_at = datetime('now') WHERE id = ?");
  return db.transaction(() => {
    const moving = ids.filter((id) => pending.get(id) !== undefined);
    const { m } = top.get() as { m: number | null };
    const base = Math.max(m ?? AUTOMATIC_PRIORITY, AUTOMATIC_PRIORITY);
    for (const [i, id] of moving.entries()) setPriority.run(base + moving.length - i, id);
    return moving;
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

export function getJobOutputsForTask(taskId: number): string[] {
  return db.prepare("SELECT output_path FROM jobs WHERE task_id = ?").pluck().all(taskId) as string[];
}

/**
 * A task now translates into another language. Its finished jobs stand for
 * the old language's files, so they go and the files stay. The rest write
 * `outputFor` their source from now on, and give up the claim on the old
 * name. A re-translate asked to replace the old language's file, so the
 * moved job is no longer forced: a file already under the new name stays.
 * Returns the finished jobs dropped and the old names of the jobs moved.
 */
export function moveTaskJobsToNewLanguage(
  taskId: number,
  outputFor: (job: { srt_path: string; output_path: string }) => string,
): { dropped: number; movedFrom: string[] } {
  const dropped = db
    .prepare("DELETE FROM jobs WHERE task_id = ? AND status IN ('done', 'skipped')")
    .run(taskId).changes;
  const waiting = db.prepare("SELECT id, srt_path, output_path FROM jobs WHERE task_id = ?").all(taskId) as Array<{
    id: number;
    srt_path: string;
    output_path: string;
  }>;
  const move = db.prepare(
    "UPDATE jobs SET output_path = ?, output_claim = NULL, force = 0, updated_at = datetime('now') WHERE id = ?",
  );
  for (const job of waiting) move.run(outputFor(job), job.id);
  return { dropped, movedFrom: waiting.map((job) => job.output_path) };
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
