import fs from "node:fs";
import path from "node:path";
import {
  countPendingJobs,
  claimJobOutput,
  claimPendingJob,
  nextPendingJob,
  nextTrackJobs,
  endJobReview,
  returnJobToQueue,
  forceJob,
  getJob,
  getJobOutputOwner,
  updateJob,
  type JobRow,
} from "./db.js";
import { getAllSettings, getTask, getSetting } from "./config.js";
import { readSettings } from "./settings-schema.js";
import { resolveConnectionPool, type ResolvedConnection, type LlmMode } from "./connections.js";
import { logger } from "./logger.js";
import { broadcast } from "./sse.js";
import { acquireConnectionLock, resetConnectionLocks } from "./connection-lock.js";
import { removeDeadJobsFor } from "./dead-jobs.js";
import { existingTaskOutput, standardOutputFor } from "./output-names.js";
import { caseKey } from "./media-paths.js";
import {
  clearHeldQueueStart,
  currentTranslationGate,
  heldQueueStart,
  holdQueueStart,
  setTranslationQueueSource,
  takeHeldStart,
} from "./gpu-gate.js";
import { EXTRACTIONS_AT_ONCE } from "./embedded/extract.js";
import { errorMessage } from "./errors.js";
import {
  abortAllJobs,
  activeJobCount,
  cancelJob,
  isConnectionOffline,
  isStopRequested,
  registerActiveJob,
  resetRunState,
  setStopRequested,
} from "./queue/state.js";
import { forgetConnectionLosses, type JobEnd, runJob } from "./queue/run-job.js";
import { prepareJobSource, readJobSource } from "./queue/batch-source.js";
import { announceReview } from "./queue/review-now.js";
import { writeJobTitle } from "./queue/titles.js";
import { recordUsage } from "./usage.js";
import { removeJobPartialOutput } from "./job-output.js";
import type { DependencyUnavailableError } from "./dependency-unavailable.js";
import type { Waiter } from "./dependency-wait.js";
import { folderMoveHoldingAny } from "./folder-move-lock.js";
import { llmWait } from "./llm-wait.js";
import { DEFAULT_TEMPERATURE } from "../shared/llm.js";
import type { QueueStartOutcome } from "../shared/jobs.js";

// The per-job state (what translates now, on which connection, what was
// cancelled) lives in ./queue/state.ts; the routes read it through these.
export {
  type JobConnection,
  getActiveJobConnections,
  getActiveJobIds,
  getCurrentJobId,
  getJobAnalyzingSince,
  getJobReviewingSince,
  getJobLivePreview,
  getJobConnection,
  getOfflineConnectionIds,
} from "./queue/state.js";

let isRunning = false;
// The jobs the live run processes: a Run of selected jobs, or null for all.
// Its workers read this set on every claim, so a job added to it runs in this
// run, in queue order.
let runFilter: Set<number> | null = null;
// A start asked for while a run of selected jobs is live: all pending jobs
// (ids undefined) or more selected ones. The live run takes it up when its
// own jobs are done, so the jobs a retry, a watcher scan or a one-off
// translation queued meanwhile are never left pending.
let requestedRun: { ids: number[] | undefined } | null = null;
// Scope explicitly requested during this run; null means all jobs.
let currentRunScope: Set<number> | null = null;
// A job found no LLM connection reachable. The run takes no new job and, once
// its jobs have settled, waits for a connection instead of finishing.
let noConnectionReachable: DependencyUnavailableError | null = null;

/** The jobs to run once a connection answers, undefined for all: the waiting run's scope, widened by starts asked for meanwhile. */
let waitingIds: number[] | undefined;

/** The queue's part in the wait for an LLM connection. */
const queueWaiter: Waiter = {
  engine: "translation",
  hasWork: () => hasPendingJobs(waitingIds ? new Set(waitingIds) : null),
  resume: () => runQueueSafely(waitingIds),
};

function rememberRunRequest(ids: number[] | undefined): void {
  if (!requestedRun) requestedRun = { ids };
  else if (!requestedRun.ids || !ids) requestedRun = { ids: undefined };
  else requestedRun = { ids: [...new Set([...requestedRun.ids, ...ids])] };
}

// A split job uses every connection, so no other file starts beside it, whichever
// way the llm_split_file setting has changed since it started.
let splitJobRunning = false;

// The worker slots still in their loop. When the slot allowed to claim has left,
// the next one by rank takes over any job queued since, instead of idling beside
// it for the rest of the run.
const liveSlots = new Set<number>();
// Track claims even when setup fails before runJob can register its controller.
const claimedJobs = new Set<number>();

// Hard ceiling on concurrent translation workers (matches the per-file connection cap).
const MAX_WORKERS = 32;

// Collect skipped jobs with existing subtitles during claim. Repair missing
// titles after the translation workers finish.
const titleRepairJobs: JobRow[] = [];
let titleRepairAbort: AbortController | null = null;

export function availablePool(pool: ResolvedConnection[]): ResolvedConnection[] {
  const available = pool.filter((conn) => !isConnectionOffline(conn.id));
  return available.length > 0 ? available : pool;
}

/** Force re-translate: the next run starts over, while its later runs may still resume it. */
export function forceJobFromScratch(id: number): number {
  const output = getJob(id)?.output_path;
  const changed = forceJob(id);
  if (changed > 0 && output) removeJobPartialOutput(output, id);
  if (changed > 0) forgetConnectionLosses(id);
  return changed;
}

export function isQueueRunning() {
  return isRunning;
}
setTranslationQueueSource(isQueueRunning);

export function isWaitingForConnection(): boolean {
  return llmWait.isWaiting("translation");
}

/**
 * The jobs a running or waiting queue is limited to: a Run of chosen jobs,
 * with the jobs started since. Null when it takes every pending job, or is idle.
 */
export function runOnlyIds(): number[] | null {
  if (isRunning) return currentRunScope && [...currentRunScope];
  if (isWaitingForConnection()) return waitingIds ?? null;
  return heldQueueStart()?.ids ?? null;
}

/**
 * Run All, or Run on chosen jobs. A run or wait limited to other chosen jobs
 * takes these too, or the whole queue for Run All, once its own are done.
 */
export function startQueue(ids?: number[]): QueueStartOutcome {
  const wasRunning = isRunning;
  const scope = runOnlyIds();
  const widens = scope !== null && (!ids?.length || ids.some((id) => !scope.includes(id)));
  runQueueSafely(ids);
  if (isRunning && !wasRunning) return "started";
  if (widens) return "joined";
  return isRunning ? "running" : "waiting";
}

/**
 * Run next on waiting jobs runNextJobs has moved to the front of the queue. A
 * run limited to chosen jobs takes them before its chosen jobs not yet
 * started, and a wait limited to chosen jobs takes them too. A run of every
 * job, or an idle queue, reaches them first already.
 */
export function runNext(ids: number[]): void {
  if (!isRunning) {
    if (runOnlyIds() !== null) runQueueSafely(ids);
    return;
  }
  if (!runFilter) return;
  for (const id of ids) {
    runFilter.add(id);
    currentRunScope?.add(id);
  }
}

export function requestStop() {
  const held = clearHeldQueueStart();
  forgetConnectionLosses();
  if (isRunning) {
    setStopRequested(true);
    // Abort every in-flight LLM request immediately — don't wait for onProgress
    abortAllJobs("stop_requested");
    titleRepairAbort?.abort();
    logger.info("queue", "Stop requested — aborting in-flight LLM calls");
  } else if (held) {
    logger.info("queue", "Queue start cancelled while waiting for the shared GPU");
    broadcast("queue:stopped", {});
  } else if (isWaitingForConnection()) {
    llmWait.leave("translation");
    logger.info("queue", "Queue stopped while waiting for an LLM connection");
    broadcast("queue:stopped", {});
  }
}

/**
 * Cancels one translating job: aborts its LLM calls, ends the job as a
 * cancelled error, and leaves the queue running — the worker that freed up
 * claims the next pending job. Unlike a stop, the job does not come back.
 */
export function requestJobCancel(jobId: number): boolean {
  if (!cancelJob(jobId)) return false;
  logger.info("queue", `Cancel requested for job #${jobId}`, jobId);
  return true;
}

/** The run marker 0.9.17 kept, which nothing reads any more. */
const LEFTOVER_RUN_MARKER = path.join(process.env.DATA_DIR || "./data", "queue-run.json");

export function resumeQueueOnBoot() {
  try {
    fs.rmSync(LEFTOVER_RUN_MARKER, { force: true });
  } catch (error) {
    logger.warn("queue", `Could not remove the old queue run file: ${errorMessage(error)}`);
  }
  const pending = countPendingJobs(null);
  if (pending === 0) return;
  logger.info("queue", `Resuming ${pending} pending job(s) found at startup`);
  runQueueSafely();
}

/**
 * Fire-and-forget queue start for call sites that do not await the run
 * (routes, watcher, boot resume). processQueue can reject — a claim or a
 * connection-resolution error propagates out of its Promise.all — and a bare
 * call would surface as an unhandled rejection that kills the process.
 */
export function runQueueSafely(onlyIds?: number[]): void {
  processQueue(onlyIds).catch((error) => {
    logger.error("queue", `Queue run failed: ${errorMessage(error) || error}`);
  });
}

export async function processQueue(onlyIds?: number[]) {
  onlyIds = onlyIds?.length ? onlyIds : undefined;
  if (isRunning) {
    if (!onlyIds?.length) currentRunScope = null;
    else if (currentRunScope) for (const id of onlyIds) currentRunScope.add(id);
    // A run of all jobs already re-checks for pending work before it ends.
    if (runFilter) rememberRunRequest(onlyIds);
    return;
  }
  if (isWaitingForConnection()) {
    // The run that follows the wait takes this start up too.
    waitingIds = waitingIds && onlyIds ? [...new Set([...waitingIds, ...onlyIds])] : undefined;
    // A start may follow a fix to the connection, so ask now instead of after the next delay.
    void llmWait.askNow();
    return;
  }
  // Convert batches already wait for an LLM connection: the queue waits with them instead of failing a job to find out.
  if (llmWait.join(queueWaiter)) {
    waitingIds = onlyIds;
    broadcast("queue:waiting", {});
    void llmWait.askNow();
    return;
  }
  const gate = currentTranslationGate();
  if (!gate.open) {
    const firstHold = heldQueueStart() === null;
    holdQueueStart(onlyIds);
    if (firstHold) broadcast("queue:waiting", {});
    logger.info(
      "queue",
      `Translation waits for ${gate.waitingFor} transcription(s) to finish: Whisper and the translation model share one GPU`,
    );
    return;
  }
  const held = clearHeldQueueStart();
  if (held) onlyIds = held.ids && onlyIds ? [...new Set([...held.ids, ...onlyIds])] : undefined;
  isRunning = true;
  currentRunScope = onlyIds?.length ? new Set(onlyIds) : null;
  resetRunState();
  resetConnectionLocks();

  let filter = onlyIds && onlyIds.length > 0 ? new Set(onlyIds) : null;
  runFilter = filter;
  let failed = false;
  try {
    const pendingCount = countPendingJobs(filter);
    logger.info("queue", `Queue started (${pendingCount} pending jobs${filter ? ", selected subset" : ""})`);
    // Adaptive worker pool: every worker re-resolves the LLM mode on each job
    // claim, so switching Single/Fallback ⇄ Parallel takes effect mid-run without
    // restarting the queue. One slot per configured connection (capped); a slot
    // only processes when the current mode permits its index (see adaptiveWorker).
    const { all } = resolveConnectionPool(getAllSettings());
    const slots = Math.max(1, Math.min(MAX_WORKERS, all.length || 1));
    logger.info("queue", `Worker pool: up to ${slots} slot${slots === 1 ? "" : "s"} (adaptive to LLM mode)`, null, {
      stage: "worker_pool",
    });
    // processQueue() is a no-op while this run is live, so a job queued while
    // the title repair is calling the LLM has nothing to start it. Repair, then
    // look for pending work again before declaring the run finished.
    do {
      const results = await Promise.allSettled(
        Array.from({ length: slots }, (_, i) =>
          runSlot(i, filter).catch((error) => {
            // Stop siblings immediately, but retain ownership until all have settled.
            setStopRequested(true);
            abortAllJobs("queue_failure");
            throw error;
          }),
        ),
      );
      const rejected = results.find((result) => result.status === "rejected");
      if (rejected?.status === "rejected") throw rejected.reason;
      if (isStopRequested() || noConnectionReachable) break;
      await repairMissingTitles();
      filter = nextRunFilter(filter);
    } while (!isStopRequested() && hasPendingJobs(filter));

    if (isStopRequested()) {
      logger.info("queue", "Queue stopped by user request");
      broadcast("queue:stopped", {});
    } else if (noConnectionReachable) {
      waitForConnection(currentRunScope ? [...currentRunScope] : undefined, noConnectionReachable);
    } else {
      logger.info("queue", "Queue finished — no more pending jobs");
      broadcast("queue:finished", {});
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Jobs that failed between claim and runJob (or while waiting for a lock)
    // have no job-level settlement. Do not disturb jobs already settled.
    try {
      for (const id of claimedJobs) {
        returnJobToQueue(id);
      }
    } finally {
      claimedJobs.clear();
      titleRepairJobs.length = 0;
      isRunning = false;
      runFilter = null;
      requestedRun = null;
      currentRunScope = null;
      noConnectionReachable = null;
      llmWait.forgetBackoff();
      resetRunState();
      resetConnectionLocks();
      // Only announce failure once all workers and queue state have settled.
      // Do not expose exception text, which can contain paths or credentials.
      if (failed) broadcast("queue:failed", {});
    }
  }
}

/** The live run's selection, widened to a start asked for meanwhile once its own jobs are done. */
function nextRunFilter(filter: Set<number> | null): Set<number> | null {
  if (!requestedRun || hasPendingJobs(filter)) return filter;
  const next = requestedRun.ids ? new Set(requestedRun.ids) : null;
  requestedRun = null;
  runFilter = next;
  logger.info("queue", `Queue continues with ${next ? "the jobs selected meanwhile" : "all pending jobs"}`);
  return next;
}

/** Ends the run without finishing it. The shared LLM wait asks the connections again after each backoff delay. */
function waitForConnection(ids: number[] | undefined, outage: DependencyUnavailableError): void {
  waitingIds = ids;
  llmWait.enter(queueWaiter, outage);
  broadcast("queue:waiting", {});
}

/** Starts a run the GPU gate held back, once the gate has opened. */
export function startHeldQueue(): void {
  if (isRunning) return;
  const start = takeHeldStart();
  if (start) runQueueSafely(start.ids);
}

/**
 * Where a job's result lives. A job queued before the language-code standard
 * writes the standard name ("Show.eng.srt", not "Show.en.srt"), unless the
 * task's output is already on disk in another spelling: then the job points
 * at that file. A skipped job's preview and download open it, and a forced
 * re-translation replaces it in place instead of leaving a second file of the
 * same language beside the new one.
 */
function resolvedOutputPath(job: JobRow): string {
  const task = getTask(job.task_id);
  if (!task) return job.output_path;
  const standard = standardOutputFor(job.srt_path, job.output_path, task);
  if (fs.existsSync(standard)) return standard;
  const existing = existingTaskOutput(job.srt_path, task);
  if (!existing) return standard;
  const owner = getJobOutputOwner(existing);
  return owner && owner.id !== job.id && caseKey(existing) !== caseKey(standard) ? standard : existing;
}

const heldByFolderMove = (job: JobRow): boolean =>
  folderMoveHoldingAny([job.srt_path, job.output_path, job.video_path]) !== null;

/**
 * Atomically claim the next pending job. Synchronous on purpose: better-sqlite3
 * calls don't yield, so concurrent pool workers can never read-then-mark the
 * same job. Returns null when the queue is drained (or stop was requested).
 * Skipped (output-exists) jobs are consumed here and the next one is tried.
 */
function claimNextJob(filter: Set<number> | null): JobRow | null {
  while (!isStopRequested()) {
    const claimed = claimPendingJob(filter, heldByFolderMove);
    if (!claimed) return null;
    claimedJobs.add(claimed.id);
    if (claimed.requested_review) {
      if (claimJobOutput(claimed.id, claimed.output_path)) {
        registerActiveJob(claimed.id);
        return claimed;
      }
      const file = path.basename(claimed.output_path);
      logger.warn("queue", `Review skipped: another job writes ${file}`, claimed.id);
      endJobReview(claimed.id);
      announceReview(claimed.id, null, { result: "failed", file });
      continue;
    }
    const outputPath = resolvedOutputPath(claimed);
    const job = { ...claimed, output_path: outputPath };
    if (caseKey(outputPath) === caseKey(job.srt_path)) {
      const error = `Refused to write over the source subtitle: ${path.basename(outputPath)} is the file this job translates`;
      logger.warn("queue", error, job.id);
      updateJob(job.id, { status: "error", error });
      continue;
    }
    removeDeadJobsFor(outputPath);
    const owner = getJobOutputOwner(outputPath);
    const exists = fs.existsSync(outputPath) && !job.force;
    const outputChanged = outputPath !== claimed.output_path;
    const needsClaim = !exists || (outputChanged && getJobOutputOwner(claimed.output_path)?.id === job.id);
    if ((owner && owner.id !== job.id) || (needsClaim && !claimJobOutput(job.id, outputPath))) {
      const error = `Output already belongs to another job: ${path.basename(outputPath)}`;
      logger.warn("queue", error, job.id);
      updateJob(job.id, { status: "error", error });
      continue;
    }
    if (outputChanged) {
      if (!needsClaim) updateJob(job.id, { output_path: outputPath });
      removeJobPartialOutput(claimed.output_path);
    }

    if (exists) {
      logger.info("queue", `Skipping job ${job.id}: output already exists (${job.output_path})`, job.id);
      updateJob(job.id, { status: "skipped" });
      removeJobPartialOutput(job.output_path, job.id);
      titleRepairJobs.push(job);
      continue;
    }

    registerActiveJob(job.id);
    return job;
  }
  return null;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Backfill title-sidecar entries for jobs whose subtitle output already
 * existed (skipped at claim time). Cached titles make this a cheap no-op per
 * folder+language; only genuinely missing titles hit the LLM. Non-fatal.
 */
async function repairMissingTitles() {
  const jobs = titleRepairJobs.splice(0);
  const typed = readSettings();
  if (jobs.length === 0) return;

  const settings = getAllSettings();
  const { pool } = resolveConnectionPool(settings);
  const primary = availablePool(pool)[0];
  if (!primary) return;
  const requestTimeoutMs = Math.max(5_000, typed.request_timeout_s * 1000);

  const abort = new AbortController();
  titleRepairAbort = abort;
  try {
    for (const job of jobs) {
      if (isStopRequested()) return;
      const task = getTask(job.task_id);
      await writeJobTitle(job, "Title repair", {
        langCode: task?.lang_code || "?",
        targetLang: task?.target_lang || "",
        connection: primary,
        temperature: DEFAULT_TEMPERATURE,
        disableToolCalls: true,
        requestTimeoutMs,
        abortSignal: abort.signal,
        onUsage: (u) => recordUsage({ ...u, jobId: job.id, src: job.srt_path, srtName: path.basename(job.srt_path) }),
      });
    }
  } finally {
    titleRepairAbort = null;
  }
}

function hasPendingJobs(filter: Set<number> | null): boolean {
  return nextPendingJob(filter, heldByFolderMove) !== null;
}

/**
 * Adaptive worker. Each loop re-resolves the current LLM mode + pool so a mode
 * change applies mid-run:
 *  - parallel (pool > 1): each worker pins its own connection and claims
 *    the next file (work-stealing); the other connections act as per-file fallbacks.
 *  - split (llm_split_file on, parallel): only the lowest live worker claims, once no other file is
 *    running, so files run one at a time and each one's chunks go to every connection.
 *  - single / fallback: only the lowest live worker runs (one file at a time); the
 *    rest idle. If the mode later widens to parallel, idle workers pick up jobs.
 * A worker exits when the queue is drained (or stop is requested).
 */
async function runSlot(index: number, filter: Set<number> | null) {
  liveSlots.add(index);
  try {
    await adaptiveWorker(index, filter);
  } finally {
    liveSlots.delete(index);
  }
}

async function adaptiveWorker(index: number, filter: Set<number> | null) {
  // Idle slots used to run a COUNT query every 500ms each; with several
  // connections configured that is a constant stream of pointless queries for
  // the whole run. Back off while idle, and reset as soon as this slot works.
  const IDLE_MIN_MS = 500;
  const IDLE_MAX_MS = 5_000;
  let idleWaitMs = IDLE_MIN_MS;
  while (!isStopRequested() && !noConnectionReachable) {
    const { mode, pool: resolvedPool } = resolveConnectionPool(getAllSettings());
    const pool = availablePool(resolvedPool);
    const parallel = mode === "parallel" && pool.length > 1;
    // Read every loop like the mode, so toggling the flag applies mid-run.
    const split = parallel && getSetting("llm_split_file") === "1";
    const concurrency = split ? 1 : parallel ? pool.length : 1;
    const waitForOtherFiles = split ? activeJobCount() > 0 : splitJobRunning;

    // In parallel without split, a slot keeps its own connection while it has one,
    // so a new file never pairs with a connection another slot still holds.
    const rank = [...liveSlots].filter((slot) => slot < index).length;
    const turn = parallel && !split && index < pool.length ? index : rank;

    if (turn >= concurrency || waitForOtherFiles) {
      // Not active under the current mode. Stay alive while anything is pending OR
      // in flight, so a mid-run widen to parallel can reactivate this slot; only
      // exit once the queue is fully drained.
      // The active-job count is in memory: check it first so a busy queue never hits the DB.
      if (activeJobCount() === 0 && !hasPendingJobs(filter)) break;
      await delay(idleWaitMs);
      idleWaitMs = Math.min(idleWaitMs * 2, IDLE_MAX_MS);
      continue;
    }
    idleWaitMs = IDLE_MIN_MS;

    const job = claimNextJob(filter);
    if (!job) break;
    const reading = job.requested_review ? null : readJobSource(job);
    // While this job translates, the tracks the next ones need are extracted.
    for (const next of nextTrackJobs(filter, EXTRACTIONS_AT_ONCE)) prepareJobSource(next);

    const order = parallel && !split ? [pool[turn], ...pool.filter((_, j) => j !== turn)] : pool;
    // Without split, a file stays on its worker's connection and the rest are fallbacks.
    const jobMode: LlmMode = split ? "parallel" : parallel ? "fallback" : mode;
    const primary = order[0];
    const sourceError = await reading;
    const releasePrimary = primary ? await acquireConnectionLock(primary) : undefined;
    let end: JobEnd = "settled";
    try {
      if (isStopRequested() || noConnectionReachable) break;
      splitJobRunning = split;
      end = await runJob(job, order, jobMode, primary ? new Set([primary.id]) : new Set<string>(), split, sourceError);
    } finally {
      splitJobRunning = false;
      releasePrimary?.();
    }
    if (typeof end === "object") {
      // A job that saved a chunk before it lost its connections was making progress, so the wait backs off from the start.
      if (end.afterChunk) llmWait.forgetBackoff();
      noConnectionReachable = end.outage;
    }
    if (end !== "settled") break;
  }
}
