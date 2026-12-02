import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { fetch as unstubbedFetch } from "undici";
import {
  addJob,
  answerAllUntil,
  chatCompletion,
  config,
  db,
  mediaDir,
  queue,
  scratch,
  useHoldingFetch,
  useSplitFetch,
  waitFor,
} from "./queue-split-harness.js";

const { default: express } = await import("express");
const { registerJobsRoutes } = await import("./routes/jobs.js");
const { registerTranslationBatchRoutes } = await import("./routes/translation-batches.js");
const batches = await import("./translation-batches.js");
const { getLogs } = await import("./db.js");

config.setSetting(
  "llm_connections",
  JSON.stringify([{ id: "a", label: "A", provider: "local", model: "m", endpoint: "http://a.test/v1", order: 0 }]),
);
config.setSetting("llm_mode", "single");
config.setSetting("disable_tool_calls", "1");
config.setSetting("auto_translate", "0");

const app = express();
app.use(express.json());
registerJobsRoutes(app);
registerTranslationBatchRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  queue.requestStop();
  server.closeAllConnections();
  server.close();
});

async function post(route: string, body: unknown = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await unstubbedFetch(`${url}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const cue = (text: string) => `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;

function folderOfEnglishSubtitles(folder: string, count: number): void {
  fs.mkdirSync(path.join(mediaDir, folder), { recursive: true });
  for (let i = 1; i <= count; i++) {
    fs.writeFileSync(path.join(mediaDir, folder, `Serenity ${i}.avi`), "");
    fs.writeFileSync(path.join(mediaDir, folder, `Serenity ${i}.en.srt`), cue(`line ${i}`));
  }
}

async function queueFolder(folder: string, { paused = false } = {}): Promise<number> {
  const queued = await post("/api/translation-batches", {
    folder,
    scope: "folder",
    embedded: false,
    langCode: "fr",
    targetLang: "French",
  });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  const id = queued.body.batchId as number;
  if (paused) assert.equal((await post(`/api/translation-batches/${id}/pause`)).status, 200);
  return id;
}

const batchJobs = (id: number) => db.getJobs().filter((job) => job.batch_id === id);
const started = () =>
  getLogs({ category: "queue" })
    .filter((log) => log.message.startsWith("Started: "))
    .reverse()
    .map((log) => log.message.slice("Started: ".length).split(" → ")[0]);
const echo = (t: Parameters<typeof useSplitFetch>[0]) =>
  useSplitFetch(t, (info) =>
    info.kind === "analysis" ? chatCompletion("Summary.") : chatCompletion(JSON.stringify(info.lines)),
  );

test("with auto-translate off, a queued folder runs, and a new automatic job still goes first", async (t) => {
  echo(t);
  folderOfEnglishSubtitles("Movies", 2);
  const before = started().length;
  const id = await queueFolder("Movies");
  const automatic = addJob({ srtExists: true, outputExists: false });

  await waitFor(() => batchJobs(id).every((job) => job.status === "done"), "the folder translation", 10_000);
  await waitFor(() => !queue.isQueueRunning(), "the queue to finish");
  assert.equal(db.getJob(automatic)?.status, "done");
  assert.deepEqual(started().slice(before), [
    path.basename(db.getJob(automatic)!.srt_path),
    "Serenity 1.en.srt",
    "Serenity 2.en.srt",
  ]);
  assert.deepEqual(batches.listActiveBatches(), [], "a finished batch leaves the queue band");
});

test("running a batch job next puts it ahead of automatic jobs; moving it back sends it behind them", async (t) => {
  echo(t);
  folderOfEnglishSubtitles("Pinned", 2);
  const id = await queueFolder("Pinned", { paused: true });
  const [, second] = batchJobs(id).sort((a, b) => a.id - b.id);
  const automatic = addJob({ srtExists: true, outputExists: false });
  assert.equal((await post("/api/jobs/run-next", { ids: [second.id] })).status, 200);
  assert.ok((db.getJob(second.id)?.priority ?? 0) > 0);

  const before = started().length;
  assert.equal((await post(`/api/translation-batches/${id}/resume`)).status, 200);
  await waitFor(() => batchJobs(id).every((job) => job.status === "done"), "the folder translation", 10_000);
  await waitFor(() => !queue.isQueueRunning(), "the queue to finish");
  assert.deepEqual(started().slice(before), [
    "Serenity 2.en.srt",
    path.basename(db.getJob(automatic)!.srt_path),
    "Serenity 1.en.srt",
  ]);

  assert.equal((await post(`/api/jobs/${second.id}/unpin`)).status, 200);
  assert.equal(db.getJob(second.id)?.priority, db.BATCH_PRIORITY);
});

test("pause holds the waiting jobs, resume runs them, cancel removes the rest and keeps finished files", async (t) => {
  const held = useHoldingFetch(t);
  folderOfEnglishSubtitles("Held", 3);
  const id = await queueFolder("Held", { paused: true });
  await queue.processQueue();
  assert.ok(
    batchJobs(id).every((job) => job.status === "pending"),
    "a paused batch is not claimed",
  );
  assert.equal(db.countPendingJobs(), 0);
  assert.deepEqual(
    batches.listActiveBatches().map((batch) => [batch.state, batch.total, batch.settled]),
    [["paused", 3, 0]],
  );
  assert.equal((await post(`/api/translation-batches/${id}/pause`)).status, 409);

  const [first, second, third] = batchJobs(id).sort((a, b) => a.id - b.id);
  assert.equal((await post(`/api/translation-batches/${id}/resume`)).status, 200);
  await answerAllUntil(held, () => db.getJob(first.id)?.status === "done");
  await waitFor(() => db.getJob(second.id)?.status === "translating", "the second job to start");
  assert.deepEqual(
    batches.listActiveBatches().map((batch) => [batch.settled, batch.translating]),
    [[1, 1]],
    "the job translating now is neither settled nor waiting",
  );

  assert.deepEqual(await post(`/api/translation-batches/${id}/cancel`), {
    status: 200,
    body: { ok: true, state: "cancelled" },
  });
  await waitFor(() => db.getJob(second.id)?.status === "error", "the running job to stop");
  await waitFor(() => !queue.isQueueRunning(), "the queue to finish");
  assert.equal(db.getJob(third.id), undefined, "the waiting job is removed");
  assert.equal(db.getJob(first.id)?.status, "done");
  assert.ok(fs.existsSync(db.getJob(first.id)!.output_path), "the finished translation stays");
  assert.deepEqual(batches.listActiveBatches(), []);
  assert.equal((await post(`/api/translation-batches/${id}/resume`)).status, 409);
  assert.equal((await post(`/api/translation-batches/999/pause`)).status, 404);
});

test("a restart keeps each batch's state, and resumes a running one with auto-translate off", async (t) => {
  echo(t);
  folderOfEnglishSubtitles("Restart", 2);
  const id = await queueFolder("Restart", { paused: true });
  const probe = path.join(scratch, "restart-probe.mts");
  fs.writeFileSync(
    probe,
    `const batches = await import(${JSON.stringify(pathToFileURL(path.resolve("src/server/translation-batches.ts")).href)});
     console.log(JSON.stringify({ states: batches.listActiveBatches().map((b) => b.state), running: batches.hasRunningBatchWork() }));`,
  );
  const restarted = () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", probe], { env: process.env, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim().split("\n").pop()!);
  };
  assert.deepEqual(restarted(), { states: ["paused"], running: false });

  assert.deepEqual(batches.applyBatchAction(id, "resume"), { kind: "changed", state: "running" });
  assert.deepEqual(restarted(), { states: ["running"], running: true });

  queue.resumeQueueOnBoot();
  await waitFor(() => batchJobs(id).every((job) => job.status === "done"), "the resumed folder translation", 10_000);
  await waitFor(() => !queue.isQueueRunning(), "the queue to finish");
});
