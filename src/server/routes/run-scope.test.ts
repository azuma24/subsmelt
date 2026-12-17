import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { streamable } from "../translator/streaming-chat-fixture.js";

// config.ts, db.ts and scanner.ts read these at import, so point them at a scratch folder first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-run-scope-"));
const mediaDir = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = mediaDir;
fs.mkdirSync(mediaDir, { recursive: true });

const { default: express } = await import("express");
const { registerJobsRoutes } = await import("./jobs.js");
const { registerCorrectionsRoutes } = await import("./corrections.js");
const db = await import("../db.js");
const config = await import("../config.js");
const queue = await import("../queue.js");
const gate = await import("../gpu-gate.js");

// The LLM answers the availability probe and holds every chat request open, so
// the job a request starts stays translating until the test cancels it.
const held: Array<() => void> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
  if (url.endsWith("/v1/models")) return new Response('{"data":[]}', { status: 200 });
  if (!url.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
  return new Promise<Response>((_resolve, reject) => {
    const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    init?.signal?.addEventListener("abort", abort, { once: true });
    held.push(abort);
  });
}) as typeof fetch);

const app = express();
app.use(express.json());
registerJobsRoutes(app);
registerCorrectionsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  queue.requestStop();
  server.closeAllConnections();
  server.close();
});

const taskId = Number(
  config.createTask({
    source_lang: "Automatic",
    target_lang: "French",
    output_pattern: "{{name}}.fr.srt",
    lang_code: "fr",
  }).lastInsertRowid,
);

async function post(route: string, body: unknown = {}): Promise<number> {
  const res = await fetch(`${url}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.status;
}

/** Run All, or Run on `ids`: what the server says it did. */
async function start(ids?: number[]): Promise<unknown> {
  const res = await fetch(`${url}/api/queue/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(ids ? { ids } : {}),
  });
  return res.json();
}

/** The jobs the running queue is limited to, sorted; null when it takes every waiting job. */
async function runOnly(): Promise<number[] | null> {
  const { runOnly } = (await (await fetch(`${url}/api/queue/status`)).json()) as { runOnly: number[] | null };
  return runOnly && [...runOnly].sort((a, b) => a - b);
}

async function waitFor(condition: () => boolean, what: string) {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

let seq = 0;
function subtitle(name: string, exists: boolean): string {
  const srt = path.join(mediaDir, `${name} ${++seq}.en.srt`);
  if (exists) fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:02,000\nA fictional greeting.\n", "utf8");
  return srt;
}

function addJob(name: string, status: string, { srtExists = true } = {}): number {
  const srt = subtitle(name, srtExists);
  const id = Number(
    db.createJob({ task_id: taskId, srt_path: srt, output_path: srt.replace(".en.srt", ".fr.srt"), video_path: null })
      .lastInsertRowid,
  );
  db.updateJob(id, { status });
  return id;
}

/** A job waiting in the queue that no request names; a run that reaches it fails it on its missing source. */
const bystander = () => addJob("Waiting elsewhere", "pending", { srtExists: false });

/** Lets the job a request started end, then waits for the run to finish. */
async function finishRun(started: number) {
  await waitFor(() => db.getJob(started)?.status === "translating", "the named job to start");
  assert.equal(queue.requestJobCancel(started), true);
  await waitFor(() => db.getJob(started)?.status === "error" && !queue.isQueueRunning(), "the run to end");
}

afterEach(async () => {
  queue.requestStop();
  for (const abort of held.splice(0)) abort();
  await waitFor(() => !queue.isQueueRunning(), "the queue to stop");
  db.default.prepare("DELETE FROM jobs").run();
});

test("Retry on a selection runs the jobs it retried and leaves the rest of the queue waiting", async () => {
  const waiting = bystander();
  const failed = addJob("Failed", "error");
  assert.equal(await post("/api/jobs/retry-selected", { ids: [failed] }), 200);
  await finishRun(failed);
  assert.equal(db.getJob(waiting)?.status, "pending");
});

test("Re-translate on a selection runs those jobs and leaves the rest of the queue waiting", async () => {
  const waiting = bystander();
  const finished = addJob("Finished", "done");
  assert.equal(await post("/api/jobs/force-selected", { ids: [finished] }), 200);
  await finishRun(finished);
  assert.equal(db.getJob(waiting)?.status, "pending");
});

test("Retry or Re-translate on a selection runs only the jobs it reset, not a waiting job named with them", async () => {
  for (const [route, status] of [
    ["retry-selected", "error"],
    ["force-selected", "done"],
  ] as const) {
    const waiting = bystander();
    const job = addJob(`Named ${route}`, status);
    assert.equal(await post(`/api/jobs/${route}`, { ids: [waiting, job] }), 200, route);
    await finishRun(job);
    assert.equal(db.getJob(waiting)?.status, "pending", route);
  }
});

test("retrying or re-translating one job runs that job and leaves the rest of the queue waiting", async () => {
  for (const [route, status] of [
    ["retry", "error"],
    ["force", "done"],
  ] as const) {
    const waiting = bystander();
    const job = addJob(`One ${route}`, status);
    assert.equal(await post(`/api/jobs/${job}/${route}`), 200, route);
    await finishRun(job);
    assert.equal(db.getJob(waiting)?.status, "pending", route);
  }
});

test("translating one file runs its job and leaves the rest of the queue waiting", async () => {
  const waiting = bystander();
  const res = await fetch(`${url}/api/jobs/translate-file`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ srtPath: subtitle("Row button", true), taskId }),
  });
  const { jobId } = (await res.json()) as { jobId: number };
  await finishRun(jobId);
  assert.equal(db.getJob(waiting)?.status, "pending");
});

test("a correction applied with re-translate runs the translations it queued again and leaves the rest of the queue waiting", async () => {
  const waiting = bystander();
  const finished = addJob("Corrected", "done");
  const source = db.getJob(finished)!.srt_path;
  fs.writeFileSync(db.getJob(finished)!.output_path, "1\n00:00:01,000 --> 00:00:02,000\nUne salutation.\n", "utf8");
  const res = await fetch(`${url}/api/corrections/apply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      rules: [{ find: "fictional", replace: "invented", stage: "source", match: "word" }],
      files: [source],
      retranslate: true,
    }),
  });
  assert.equal(res.status, 200);
  const report = (await res.json()) as { retranslated: number; outcome: unknown };
  assert.equal(report.retranslated, 1);
  assert.equal(report.outcome, "started");
  assert.deepEqual(await runOnly(), [finished]);
  await finishRun(finished);
  assert.equal(db.getJob(waiting)?.status, "pending");
});

/** Retries a failed job, which starts a run of that job alone, and waits for it to translate. */
async function retryAlone(name: string): Promise<number> {
  const failed = addJob(name, "error");
  assert.equal(await post(`/api/jobs/${failed}/retry`), 200);
  await waitFor(() => db.getJob(failed)?.status === "translating", "the retried job to start");
  return failed;
}

test("Run All while a run of chosen jobs is live joins it: the rest of the queue runs once those are done", async () => {
  const waiting = addJob("Waits for Run All", "pending");
  const retried = await retryAlone("Retried before Run All");
  assert.deepEqual(await runOnly(), [retried]);

  assert.deepEqual(await start(), { ok: true, outcome: "joined" });
  assert.equal(await runOnly(), null);
  assert.equal(queue.requestJobCancel(retried), true);
  await waitFor(() => db.getJob(waiting)?.status === "translating", "the rest of the queue to run");
});

test("Run on chosen jobs while a run of other chosen jobs is live adds them to it and leaves the rest waiting", async () => {
  const waiting = bystander();
  const chosen = addJob("Chosen meanwhile", "pending");
  const retried = await retryAlone("Retried before Run");

  assert.deepEqual(await start([chosen]), { ok: true, outcome: "joined" });
  assert.deepEqual(
    await runOnly(),
    [chosen, retried].sort((a, b) => a - b),
  );
  assert.equal(queue.requestJobCancel(retried), true);
  await finishRun(chosen);
  assert.equal(db.getJob(waiting)?.status, "pending");
});

test("Run next while a run of chosen jobs is live adds the jobs it moves to that run", async () => {
  const waiting = bystander();
  const moved = addJob("Run next meanwhile", "pending");
  const retried = await retryAlone("Retried before Run next");

  assert.equal(await post("/api/jobs/run-next", { ids: [moved] }), 200);
  assert.deepEqual(
    await runOnly(),
    [moved, retried].sort((a, b) => a - b),
  );
  assert.equal(queue.requestJobCancel(retried), true);
  await finishRun(moved);
  assert.equal(db.getJob(waiting)?.status, "pending");
});

test("Run All says whether it started the queue, found every job already running, or waits for the GPU", async () => {
  const first = addJob("Started by Run All", "pending");
  assert.deepEqual(await start(), { ok: true, outcome: "started" });
  await waitFor(() => db.getJob(first)?.status === "translating", "the queue to start");
  assert.deepEqual(await start(), { ok: true, outcome: "running" });
  queue.requestStop();
  await waitFor(() => !queue.isQueueRunning(), "the queue to stop");

  config.setSetting("gpu_shared", "1");
  gate.setYoutubeBacklogSource(() => 1);
  try {
    assert.deepEqual(await start(), { ok: true, outcome: "waiting" });
  } finally {
    queue.requestStop();
    gate.setYoutubeBacklogSource(() => 0);
    config.setSetting("gpu_shared", "0");
  }
});

test("after a crash during a run of chosen jobs, a restart runs every waiting job and names no chosen ones", async () => {
  const waiting = addJob("Waiting at the crash", "pending");
  const chosen = addJob("Chosen at the crash", "pending");

  queue.resumeQueueOnBoot();
  await waitFor(() => db.getJob(waiting)?.status === "translating", "the job nobody chose to start");
  assert.equal(await runOnly(), null, "the band shows the whole queue running");
  assert.equal(queue.requestJobCancel(waiting), true);
  await waitFor(() => db.getJob(chosen)?.status === "translating", "the chosen job to run in the same run");
});

/** Retries two failed jobs as one Run, and waits for the first of them to translate. */
async function retryTwo(label: string): Promise<[number, number]> {
  const first = addJob(`${label}: chosen first`, "error");
  const second = addJob(`${label}: chosen second`, "error");
  assert.equal(await post("/api/jobs/retry-selected", { ids: [first, second] }), 200);
  await waitFor(() => db.getJob(first)?.status === "translating", "the first chosen job to start");
  return [first, second];
}

/** Ends the job translating now and names the job the run starts after it. */
async function nextAfter(running: number, candidates: number[]): Promise<number | undefined> {
  assert.equal(queue.requestJobCancel(running), true);
  const translating = () => candidates.find((id) => db.getJob(id)?.status === "translating");
  await waitFor(() => translating() !== undefined, "the run to start its next job");
  return translating();
}

test("Run next during a run of chosen jobs runs the job it moves before the chosen jobs not yet started", async () => {
  const waiting = bystander();
  const [first, second] = await retryTwo("Run next");
  const moved = addJob("Run next: moved", "pending");

  assert.equal(await post("/api/jobs/run-next", { ids: [moved] }), 200);
  assert.equal(await nextAfter(first, [second, moved]), moved, "the moved job runs before the chosen one waiting");
  assert.equal(await nextAfter(moved, [second]), second, "the chosen one still runs in this run");
  assert.equal(db.getJob(waiting)?.status, "pending");
});

test("Run next after Run All joined a run of chosen jobs still runs the job it moves next", async () => {
  const waiting = bystander();
  const [first, second] = await retryTwo("Run All, then Run next");
  assert.deepEqual(await start(), { ok: true, outcome: "joined" });
  const moved = addJob("Run All, then Run next: moved", "pending");

  assert.equal(await post("/api/jobs/run-next", { ids: [moved] }), 200);
  assert.equal(await nextAfter(first, [second, moved, waiting]), moved, "the moved job runs next");
});

test("Run on chosen jobs already in a run of chosen jobs says the run already has them", async () => {
  const [first, second] = await retryTwo("Run again");
  assert.deepEqual(await start([second]), { ok: true, outcome: "running" }, "the chosen job not yet started");
  assert.deepEqual(await start([first, second]), { ok: true, outcome: "running" }, "both chosen jobs");
});

test("Run that finds the GPU free for a start it held says it started the queue", async () => {
  const held = addJob("Held for the GPU", "pending");
  const chosen = addJob("Chosen once the GPU is free", "pending");
  config.setSetting("gpu_shared", "1");
  gate.setYoutubeBacklogSource(() => 1);
  try {
    assert.deepEqual(await start([held]), { ok: true, outcome: "waiting" });
    gate.setYoutubeBacklogSource(() => 0);
    assert.deepEqual(await start([chosen]), { ok: true, outcome: "started" });
    assert.deepEqual(
      await runOnly(),
      [held, chosen].sort((a, b) => a - b),
    );
  } finally {
    gate.setYoutubeBacklogSource(() => 0);
    config.setSetting("gpu_shared", "0");
  }
});
