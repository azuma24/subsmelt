import type { JobRow } from "./jobs.js";

type QueueJob = Pick<JobRow, "id" | "status" | "priority" | "created_at" | "started_at" | "batch_id">;

/**
 * Where a job stands in the queue: translating now, its place in line (1 runs
 * next), or held by a paused batch. A primitive, so memoized rows compare it by value.
 */
export type QueuePlace = "translating" | number | "paused";

// SQLite sorts NULL before any text, and its datetime('now') strings compare in time order.
const ascending = (a: string | null, b: string | null) =>
  a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1;

/** Translating jobs in the order they started. */
export function byStartTime(a: QueueJob, b: QueueJob): number {
  return ascending(a.started_at, b.started_at) || a.id - b.id;
}

/** The order claimPendingJob (src/server/db.ts) takes pending jobs in: priority DESC, created_at ASC, id ASC. */
export function compareClaimOrder(a: QueueJob, b: QueueJob): number {
  return b.priority - a.priority || ascending(a.created_at, b.created_at) || a.id - b.id;
}

/**
 * The queue as it will run: translating jobs by start time, then pending jobs
 * in the order the server claims them, then the jobs of paused batches, which
 * the server skips until the batch resumes. The map's iteration order is that
 * order; jobs in no other status are left out.
 */
export function queueOrder(jobs: readonly QueueJob[], pausedBatchIds: ReadonlySet<number>): Map<number, QueuePlace> {
  const isPaused = (job: QueueJob) => job.batch_id !== null && pausedBatchIds.has(job.batch_id);
  const pending = jobs.filter((job) => job.status === "pending").sort(compareClaimOrder);
  const translating = jobs.filter((job) => job.status === "translating").sort(byStartTime);
  const places = new Map<number, QueuePlace>(translating.map((job) => [job.id, "translating"]));
  for (const [i, job] of pending.filter((job) => !isPaused(job)).entries()) places.set(job.id, i + 1);
  for (const job of pending.filter(isPaused)) places.set(job.id, "paused");
  return places;
}

/** The `ids` that are in the queue, in queue order, so a moved selection keeps the order it was listed in. */
export function inQueueOrder(queue: ReadonlyMap<number, QueuePlace>, ids: ReadonlySet<number>): number[] {
  return Array.from(queue.keys()).filter((id) => ids.has(id));
}
