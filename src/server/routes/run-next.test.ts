import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { queueOrder } from "../../shared/queue-order.js";

// config.ts, db.ts and scanner.ts read these at import, so point them at a scratch folder first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-run-next-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = path.join(root, "media");
fs.mkdirSync(process.env.MEDIA_DIR, { recursive: true });

const { default: express } = await import("express");
const { registerJobsRoutes } = await import("./jobs.js");
const db = await import("../db.js");
const { default: sqlite } = await import("../db.js");
const batches = await import("../translation-batches.js");
const { addTaskRows } = await import("../tasks.fixtures.js");
addTaskRows(sqlite, 1);

const app = express();
app.use(express.json());
registerJobsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  server.closeAllConnections();
  server.close();
});

async function post(route: string, body: unknown = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${url}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

let seq = 0;
function addJob(
  name: string,
  { createdAt = "2026-12-01 10:00:00", status = "pending", batchId = undefined as number | undefined } = {},
): number {
  const srt = `/media/Serenity/${name}.en.srt`;
  addTaskRows(sqlite, seq + 1);
  db.createJob({
    task_id: ++seq,
    srt_path: srt,
    output_path: `${srt}.fr`,
    video_path: null,
    status,
    batch_id: batchId,
  });
  const { id } = db.getJobBySrtAndTask(srt, seq)!;
  sqlite
    .prepare("UPDATE jobs SET created_at = ?, started_at = ? WHERE id = ?")
    .run(createdAt, status === "translating" ? createdAt : null, id);
  return id;
}

function clearJobs(): void {
  sqlite.prepare("DELETE FROM jobs").run();
}

/** Ids in the order the server hands them to workers, claimed until nothing is claimable. */
function claimAll(): number[] {
  const claimed: number[] = [];
  for (let job = db.claimPendingJob(); job; job = db.claimPendingJob()) claimed.push(job.id);
  return claimed;
}

const pausedBatchIds = () =>
  new Set(
    batches
      .listActiveBatches()
      .filter((b) => b.state === "paused")
      .map((b) => b.id),
  );
const idsWhere = (order: ReturnType<typeof queueOrder>, held: boolean) =>
  [...order].filter(([, place]) => (place === "paused") === held && place !== "translating").map(([id]) => id);

test("the place in line the Library shows is the order the server claims jobs in", async () => {
  clearJobs();
  const running = batches.createBatch({ folder: "Serenity", scope: "folder", taskId: 1 });
  const paused = batches.createBatch({ folder: "Anchor", scope: "folder", taskId: 1 });
  batches.applyBatchAction(paused, "pause");

  const translating = addJob("Running", { status: "translating" });
  const later = addJob("Later", { createdAt: "2026-12-01 11:00:00" });
  const earlier = addJob("Earlier", { createdAt: "2026-12-01 09:00:00" });
  const sameSecondA = addJob("Same second A");
  const sameSecondB = addJob("Same second B");
  const batchFirst = addJob("Batch 1", { batchId: running, createdAt: "2026-12-01 08:00:00" });
  const batchSecond = addJob("Batch 2", { batchId: running, createdAt: "2026-12-01 08:00:00" });
  const held = addJob("Held", { batchId: paused, createdAt: "2026-12-01 07:00:00" });
  addJob("Finished", { status: "done" });
  assert.equal((await post("/api/jobs/run-next", { ids: [sameSecondB] })).status, 200);
  assert.equal((await post("/api/jobs/run-next", { ids: [batchSecond] })).status, 200);

  const order = queueOrder(db.getJobsForList(), pausedBatchIds());
  assert.deepEqual(
    [...order.keys()],
    [translating, batchSecond, sameSecondB, earlier, sameSecondA, later, batchFirst, held],
  );
  assert.equal(order.get(batchSecond), 1);
  assert.equal(order.get(later), 5);
  assert.equal(order.get(held), "paused");

  assert.deepEqual(claimAll(), idsWhere(order, false), "the server claims in the listed order");
  batches.applyBatchAction(paused, "resume");
  assert.deepEqual(claimAll(), idsWhere(order, true), "a paused batch's jobs run once it resumes");
});

test("run-next puts the selection at the front in the order given, in one request", async () => {
  clearJobs();
  const [a, b, c, d] = ["A", "B", "C", "D"].map((name, i) => addJob(name, { createdAt: `2026-12-01 10:00:0${i}` }));
  assert.equal((await post("/api/jobs/run-next", { ids: [a] })).status, 200);

  const res = await post("/api/jobs/run-next", { ids: [d, c] });
  assert.deepEqual(res, { status: 200, body: { ok: true, moved: 2, ignored: 0 } });
  assert.deepEqual(claimAll(), [d, c, a, b]);
});

test("run-next ignores jobs that are not waiting and says how many", async () => {
  clearJobs();
  const waiting = addJob("Waiting");
  const other = addJob("Other", { createdAt: "2026-12-01 09:00:00" });
  const running = addJob("Running", { status: "translating" });
  const done = addJob("Done", { status: "done" });
  const priorities = () => [running, done].map((id) => db.getJob(id)?.priority);
  const before = priorities();

  const res = await post("/api/jobs/run-next", { ids: [running, waiting, done, 999_999] });
  assert.deepEqual(res, { status: 200, body: { ok: true, moved: 1, ignored: 3 } });
  assert.deepEqual(priorities(), before, "jobs that are not pending keep their place");
  assert.deepEqual(claimAll(), [waiting, other]);
});

test("run-next refuses a body without a list of job ids", async () => {
  for (const body of [{}, { ids: "1" }, { ids: [1, -2] }, { ids: [1.5] }]) {
    assert.equal((await post("/api/jobs/run-next", body)).status, 400, JSON.stringify(body));
  }
});

test("Move back returns a job to its place among the automatic jobs, or a batch job behind them", async () => {
  clearJobs();
  const batch = batches.createBatch({ folder: "Serenity", scope: "folder", taskId: 1 });
  const first = addJob("First", { createdAt: "2026-12-01 09:00:00" });
  const second = addJob("Second", { createdAt: "2026-12-01 10:00:00" });
  const batchJob = addJob("Batch", { batchId: batch, createdAt: "2026-12-01 08:00:00" });
  await post("/api/jobs/run-next", { ids: [batchJob, second] });

  assert.equal((await post(`/api/jobs/${second}/unpin`)).status, 200);
  assert.equal((await post(`/api/jobs/${batchJob}/unpin`)).status, 200);
  assert.deepEqual(claimAll(), [first, second, batchJob]);
});
