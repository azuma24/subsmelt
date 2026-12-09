import type { DependencyWaitStatus } from "./dependency-wait.js";
import type { QualityFlag, QualityReport } from "./quality.js";
import type { ActiveReviewMode, JobReview } from "./review.js";
import type { TranslationBatch } from "./translation-batches.js";

export type JobStatus = "pending" | "translating" | "done" | "error" | "skipped";

/** A `jobs` row as stored in SQLite. */
export interface JobRow {
  id: number;
  task_id: number;
  srt_path: string;
  output_path: string;
  video_path: string | null;
  status: string;
  priority: number;
  force: number;
  total_cues: number;
  completed_cues: number;
  error: string | null;
  analysis_context: string | null;
  /** What analysis_context was made from (see translator/work-key.ts). */
  analysis_work_key: string | null;
  used_connections: string | null;
  /** Lines every connection declined, which kept their source text; null until the job is done. */
  kept_source_lines: number | null;
  /** Lines the model sent back untranslated, retried or not, which kept its answer; null until the job is done. */
  untranslated_lines: number | null;
  /** What the transcript cleanup did, as JSON (see transcript-cleanup.ts); null when it never ran for this job. */
  transcript_cleanup: string | null;
  review_pass: string | null;
  /** The mode Review now asked for while the job waits for or runs that review; null for a translation. */
  requested_review: ActiveReviewMode | null;
  duration_seconds: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  /** When the job was claimed (SQLite UTC timestamp); null while pending. */
  started_at: string | null;
  batch_id: number | null;
  source_track?: number | null;
  created_at: string | null;
  updated_at: string | null;
}

/** The LLM connection ("machine") a translating job runs on. */
export interface JobConnection {
  id: string;
  label: string;
  host: string;
  model: string;
}

/**
 * A job as GET /api/jobs and /api/queue/status return it: the row with its
 * task's languages, normalised token counts, an approximate cost and the live
 * connection. The list leaves out analysis_context, which can be large.
 */
export interface Job extends Omit<JobRow, "analysis_context" | "analysis_work_key" | "input_tokens" | "output_tokens"> {
  analysis_context?: string | null;
  input_tokens: number;
  output_tokens: number;
  /** APPROXIMATE estimated USD cost; null for unknown or local models (tokens are still tracked). */
  est_cost: number | null;
  target_lang: string;
  lang_code: string;
  source_lang: string;
  connection: JobConnection | null;
  /** When the running analysis pass started (ms since epoch), or null. It runs before any cue can finish. */
  analyzing_since: number | null;
  /** When the running review started (ms since epoch), or null. It runs once every cue is translated. */
  reviewing_since: number | null;
}

export interface JobsResponse {
  jobs: Job[];
  queueRunning: boolean;
  currentJobId: number | null;
  batches: TranslationBatch[];
}

export interface QueueStatus {
  running: boolean;
  waitingForGpu: boolean;
  /** No LLM connection could be reached. The queue asks again after a backoff and continues once one answers. */
  waitingForConnection: boolean;
  /** The dependencies that work waits for: the Whisper backend first, then the LLM connections. */
  dependencyWaits: DependencyWaitStatus[];
  currentJobId: number | null;
  currentJob: Job | null;
  /** Parallel mode: every translating job with the connection running it. */
  activeConnections: ({ jobId: number } & JobConnection)[];
  pendingCount: number;
  watcherRunning: boolean;
  /** The jobs the running or waiting queue is limited to, a Run of chosen jobs; null when it takes every waiting job. */
  runOnly: number[] | null;
}

/**
 * What Run All or Run on chosen jobs did: started the queue, added jobs to a
 * run or wait limited to other chosen jobs, found the run already has them,
 * or waits for the shared GPU or an LLM connection.
 */
export type QueueStartOutcome = "started" | "joined" | "running" | "waiting";

export interface PreviewLine {
  index: number;
  original: string;
  translated: string;
  start?: number;
  end?: number;
  flags?: QualityFlag[];
}

export interface JobPreview {
  targetLang: string;
  srtPath: string;
  outputPath: string;
  analysis?: string;
  totalLines: number;
  lines: PreviewLine[];
  canDownloadBilingual?: boolean;
  /** Present for a finished job while quality checks are on. */
  quality?: QualityReport;
  review?: JobReview;
}

/** A `logs` row as stored in SQLite and returned by GET /api/logs. */
export interface LogRow {
  id: number;
  timestamp: string;
  level: string;
  category: string;
  message: string;
  job_id: number | null;
  meta: string | null;
}
