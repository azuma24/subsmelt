import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import {
  addJob,
  chatCompletion,
  config,
  db,
  moduleFetch,
  queue,
  splitSrt,
  srtCueTexts,
  useConnections,
  waitFor,
} from "./queue-split-harness.js";
import { streamable } from "./translator/streaming-chat-fixture.js";
import type { JobPreview, JobsResponse } from "../shared/jobs.js";
import { parseReviewOutcome, type ReviewMode } from "../shared/review.js";

const { default: express } = await import("express");
const { registerJobsRoutes } = await import("./routes/jobs.js");

const app = express();
app.use(express.json());
registerJobsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address() as AddressInfo;
after(() => {
  server.closeAllConnections();
  server.close();
});

async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const headers = { "content-type": "application/json" };
    http
      .request({ host: "127.0.0.1", port, path, method, headers }, resolve)
      .on("error", reject)
      .end(body === undefined ? undefined : JSON.stringify(body));
  });
  let text = "";
  for await (const chunk of res) text += chunk;
  return { status: res.statusCode ?? 0, body: JSON.parse(text) as T };
}
const preview = async (job: number) => (await api<JobPreview>("GET", `/api/jobs/${job}/preview`)).body;
const reviewNow = (job: number) => api<{ mode?: string; code?: string }>("POST", `/api/jobs/${job}/review`);

interface Sent {
  index: number;
  source: string;
  translation: string;
}

interface Llm {
  reviews: Sent[][];
  translated: string[];
  answer: (lines: Sent[]) => unknown[];
  stall?: (lines: Sent[]) => boolean;
  down?: boolean;
}

function useLlm(t: TestContext, answer: Llm["answer"]): Llm {
  const llm: Llm = { reviews: [], translated: [], answer };
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    if (llm.down)
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("down"), { code: "ECONNREFUSED" }) });
    if (String(input instanceof Request ? input.url : input).endsWith("/models")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    const system = String(body.messages?.find((m: { role: string }) => m.role === "system")?.content ?? "");
    const user = String(body.messages?.find((m: { role: string }) => m.role === "user")?.content ?? "");
    if (system.includes("meaning errors")) {
      const { lines } = JSON.parse(user.slice(user.lastIndexOf("\n{\n") + 1)) as { lines: Sent[] };
      llm.reviews.push(lines);
      if (llm.stall?.(lines)) {
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          ),
        );
      }
      return chatCompletion(JSON.stringify({ flags: llm.answer(lines) }));
    }
    if (system.includes("subtitle content analyst")) return chatCompletion("Summary.");
    const lines = JSON.parse(user.slice(user.lastIndexOf("["))) as string[];
    llm.translated.push(...lines);
    return chatCompletion(JSON.stringify(lines.map((line) => `Z-${line}`)));
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = moduleFetch;
  });
  return llm;
}

const NOTE = "Dice dos, no tres.";
const CORRECTED = "Z-cue 2 corregido";
const flagLine = (index: number, suggestion = `Z-cue ${index} corregido`) => ({
  index,
  issue: "meaning",
  note: NOTE,
  suggestion,
});
const flagCue2: Llm["answer"] = (lines) => (lines.some((line) => line.index === 2) ? [flagLine(2, CORRECTED)] : []);

/** A job translated with the review off, so it holds no review yet. */
async function useTranslatedJob(t: TestContext, cues = 3) {
  config.setSetting("review_pass", "off");
  useConnections("single", [
    { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
  ]);
  const job = addJob({ srtExists: false, outputExists: false });
  const { srt_path: srtPath, output_path: outputPath } = db.getJob(job)!;
  fs.writeFileSync(srtPath, splitSrt(cues), "utf8");
  t.after(() => {
    config.setSetting("review_pass", "off");
    db.deleteJob(job);
  });
  await queue.processQueue();
  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  return { job, outputPath };
}

async function reviewed(job: number, mode: ReviewMode = "off") {
  config.setSetting("review_pass", mode);
  const response = await reviewNow(job);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  await waitFor(() => db.getJob(job)?.status === "done" && !queue.isQueueRunning(), "the review to finish");
  return response.body;
}

const usageKinds = (job: number) =>
  (db.default.prepare("SELECT kind FROM llm_usage WHERE job_id = ?").all(job) as { kind: string }[]).map((r) => r.kind);
const outcome = (job: number) => parseReviewOutcome(db.getJob(job)?.review_pass);
const cueHeaders = (srt: string) =>
  srt
    .trim()
    .split(/\n\n+/)
    .map((block) => block.split("\n").slice(0, 2).join("\n"));

test("Review now with the review off flags in flag mode, changes nothing in the file, and translates nothing", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  const translatedBytes = fs.readFileSync(outputPath);
  const before = db.getJob(job)!;
  const translatedLines = llm.translated.length;

  assert.equal((await reviewed(job, "off")).mode, "flag");

  assert.deepEqual(fs.readFileSync(outputPath), translatedBytes);
  assert.equal(llm.translated.length, translatedLines);
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag" });
  assert.deepEqual((await preview(job)).review?.flags, [
    {
      index: 2,
      issue: "meaning",
      note: NOTE,
      suggestion: CORRECTED,
      translation: "Z-cue 2",
      applied: false,
      dismissed: false,
    },
  ]);
  assert.deepEqual(
    usageKinds(job).filter((kind) => kind === "review"),
    ["review"],
  );
  const after = db.getJob(job)!;
  assert.ok((after.input_tokens ?? 0) > (before.input_tokens ?? 0), "the review's tokens add to the translation's");
  assert.equal(after.used_connections, before.used_connections);
  assert.equal(after.duration_seconds, before.duration_seconds);
  assert.equal(after.requested_review, null);
});

test("Review now in fix mode corrects the file as it is on disk, keeping a manual edit and every timing", async (t) => {
  useLlm(t, (lines) => lines.flatMap((line) => (line.index <= 2 ? [flagLine(line.index)] : [])));
  const { job, outputPath } = await useTranslatedJob(t);
  const edited = await api("PUT", `/api/jobs/${job}/cues`, { edits: [{ index: 1, text: "Z-cue 1 a mano" }] });
  assert.equal(edited.status, 200);
  const headers = cueHeaders(fs.readFileSync(outputPath, "utf8"));

  assert.equal((await reviewed(job, "fix")).mode, "fix");

  const output = fs.readFileSync(outputPath, "utf8");
  assert.deepEqual(srtCueTexts(output), ["Z-cue 1 corregido", "Z-cue 2 corregido", "Z-cue 3"]);
  assert.deepEqual(cueHeaders(output), headers);
  const flags = (await preview(job)).review?.flags ?? [];
  assert.deepEqual(
    flags.map((flag) => [flag.index, flag.translation, flag.applied]),
    [
      [1, "Z-cue 1 a mano", true],
      [2, "Z-cue 2", true],
    ],
  );
});

test("a new review replaces the earlier flags, a dismissed one included", async (t) => {
  let flagged = 2;
  useLlm(t, (lines) => lines.flatMap((line) => (line.index === flagged ? [flagLine(flagged)] : [])));
  const { job } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  assert.equal((await api("PUT", `/api/jobs/${job}/review-flags/2`, { dismissed: true })).status, 200);

  flagged = 3;
  await reviewed(job, "flag");

  assert.deepEqual(
    ((await preview(job)).review?.flags ?? []).map((flag) => [flag.index, flag.dismissed]),
    [[3, false]],
  );
});

test("while it reviews, the job holds its file and says so; a stop sends it back to wait, and it goes on from where it was", async (t) => {
  let stalled = true;
  const llm = useLlm(t, flagCue2);
  llm.stall = (lines) => stalled && lines.some((line) => line.index === 41);
  const { job, outputPath } = await useTranslatedJob(t, 45);
  config.setSetting("review_pass", "flag");
  assert.equal((await reviewNow(job)).status, 200);
  await waitFor(() => llm.reviews.length === 2, "the second batch to stall");

  const listed = (await api<JobsResponse>("GET", "/api/jobs")).body.jobs.find((row) => row.id === job);
  assert.equal(listed?.status, "translating");
  assert.notEqual(listed?.reviewing_since, null);
  const refused = await api<{ code?: string }>("PUT", `/api/jobs/${job}/cues`, { edits: [{ index: 1, text: "x" }] });
  assert.equal(refused.body.code, "output_in_use");

  queue.requestStop();
  await waitFor(() => !queue.isQueueRunning(), "the queue to stop");
  assert.equal(db.getJob(job)?.status, "pending");
  assert.equal(db.getJob(job)?.requested_review, "flag");

  stalled = false;
  await queue.processQueue([job]);

  assert.equal(db.getJob(job)?.status, "done");
  assert.equal(llm.reviews[2][0].index, 41, "the run after the stop starts at the batch it had reached");
  assert.equal(srtCueTexts(fs.readFileSync(outputPath, "utf8"))[1], "Z-cue 2");
  assert.deepEqual(
    ((await preview(job)).review?.flags ?? []).map((flag) => flag.index),
    [2],
  );
});

test("a cancelled review leaves the job done, with its file and earlier review as they were", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  const earlier = db.getJob(job)?.review_pass;
  const bytes = fs.readFileSync(outputPath);
  llm.stall = () => true;
  config.setSetting("review_pass", "fix");
  assert.equal((await reviewNow(job)).status, 200);
  await waitFor(() => db.getJob(job)?.status === "translating" && llm.reviews.length === 2, "the review to start");

  assert.equal((await api("POST", `/api/jobs/${job}/cancel`)).status, 200);
  await waitFor(() => !queue.isQueueRunning(), "the queue to finish");

  assert.equal(db.getJob(job)?.status, "done");
  assert.equal(db.getJob(job)?.error, null);
  assert.equal(db.getJob(job)?.review_pass, earlier);
  assert.deepEqual(fs.readFileSync(outputPath), bytes);
});

test("a review left by a restart goes on as a review, not a translation", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  const bytes = fs.readFileSync(outputPath);
  const translatedLines = llm.translated.length;
  db.requestJobReview(job, "flag");
  db.default.prepare("UPDATE jobs SET status = 'translating' WHERE id = ?").run(job);

  db.resetInterruptedJobs();
  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done");
  assert.equal(llm.translated.length, translatedLines);
  assert.deepEqual(fs.readFileSync(outputPath), bytes);
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag" });
});

test("a review that reaches no connection waits for one, and the earlier review stays meanwhile", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  const earlier = db.getJob(job)?.review_pass;
  llm.down = true;
  t.after(() => queue.requestStop());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  db.requestJobReview(job, "flag");

  let settled = false;
  void queue.processQueue([job]).finally(() => {
    settled = true;
  });
  for (let elapsed = 0; elapsed < 30 * 60_000 && !settled; elapsed += 1_000) {
    t.mock.timers.tick(1_000);
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.ok(settled, "the run ended to wait for a connection");
  assert.ok(queue.isWaitingForConnection());
  assert.equal(db.getJob(job)?.status, "pending");
  assert.equal(db.getJob(job)?.requested_review, "flag");
  assert.equal(db.getJob(job)?.review_pass, earlier);
});

test("Review now refuses a job that is not finished, a format it cannot read, and a missing file", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);

  fs.rmSync(outputPath);
  assert.equal((await reviewNow(job)).body.code, "output_missing");
  db.default.prepare("UPDATE jobs SET output_path = ? WHERE id = ?").run(`${outputPath}.txt`, job);
  assert.equal((await reviewNow(job)).body.code, "review_unsupported_format");
  db.updateJob(job, { status: "error" });
  assert.equal((await reviewNow(job)).body.code, "review_not_done");
  assert.equal(db.getJob(job)?.requested_review, null);
});

test("taking a queued review out of the queue ends the review and keeps the job, its file and its earlier review", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  const earlier = db.getJob(job)?.review_pass;
  const bytes = fs.readFileSync(outputPath);

  for (const remove of [
    () => api("DELETE", `/api/jobs/${job}`),
    () => api("POST", "/api/jobs/delete-selected", { ids: [job] }),
  ]) {
    assert.equal(db.requestJobReview(job, "fix"), 1);
    assert.equal((await remove()).status, 200);
    assert.equal(db.getJob(job)?.status, "done");
    assert.equal(db.getJob(job)?.requested_review, null);
    assert.equal(db.getJob(job)?.review_pass, earlier);
    assert.deepEqual(fs.readFileSync(outputPath), bytes);
  }
});
