import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { config, db, queue, srtCueTexts, waitFor } from "./queue-split-harness.js";
import {
  api,
  CORRECTED,
  flagCue2,
  flagLine,
  NOTE,
  outcome,
  preview,
  reviewed,
  reviewNow,
  usageKinds,
  useLlm,
  useTranslatedJob,
} from "./queue-review-harness.js";
import type { JobsResponse } from "../shared/jobs.js";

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
  assert.equal(after.input_tokens, before.input_tokens, "the review's tokens stay out of the translation's totals");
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

test("Review now runs the mode it was sent, whatever the setting holds by then", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  const translatedBytes = fs.readFileSync(outputPath);

  config.setSetting("review_pass", "fix");
  assert.equal((await reviewNow(job, "flag")).body.mode, "flag");
  await waitFor(() => db.getJob(job)?.requested_review === null && !queue.isQueueRunning(), "the review to finish");
  assert.deepEqual(fs.readFileSync(outputPath), translatedBytes, "a review confirmed as Flag writes nothing");
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag" });

  config.setSetting("review_pass", "off");
  assert.equal((await reviewNow(job, "fix")).body.mode, "fix");
  await waitFor(() => db.getJob(job)?.requested_review === null && !queue.isQueueRunning(), "the review to finish");
  assert.deepEqual(srtCueTexts(fs.readFileSync(outputPath, "utf8")), ["Z-cue 1", CORRECTED, "Z-cue 3"]);
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "fix" });
});

test("Review now refuses a request that names no mode, or one it does not run, and queues nothing", async (t) => {
  useLlm(t, flagCue2);
  const { job } = await useTranslatedJob(t);
  config.setSetting("review_pass", "fix");

  const unnamed = await api<{ code?: string }>("POST", `/api/jobs/${job}/review`);
  assert.deepEqual([unnamed.status, unnamed.body.code], [400, "review_mode_invalid"]);
  for (const mode of ["off", "rewrite", "", null, ["fix"]]) {
    const refused = await reviewNow(job, mode);
    assert.deepEqual([refused.status, refused.body.code], [400, "review_mode_invalid"], JSON.stringify(mode));
  }
  assert.equal(db.getJob(job)?.requested_review, null);
  assert.equal(outcome(job), null);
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
  assert.deepEqual([listed?.status, listed?.review_state], ["done", "running"]);
  assert.notEqual(listed?.reviewing_since, null);
  const refused = await api<{ code?: string }>("PUT", `/api/jobs/${job}/cues`, { edits: [{ index: 1, text: "x" }] });
  assert.equal(refused.body.code, "output_in_use");

  queue.requestStop();
  await waitFor(() => !queue.isQueueRunning(), "the queue to stop");
  assert.equal(db.getJob(job)?.status, "done");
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
  assert.equal((await reviewNow(job, "fix")).status, 200);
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
  assert.equal(db.getJob(job)?.status, "done");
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

test("removing waiting translations from the queue leaves a job queued for review, and its review, alone", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  const earlier = db.getJob(job)?.review_pass;
  const bytes = fs.readFileSync(outputPath);
  assert.equal(db.requestJobReview(job, "fix"), 1);

  const removed = await api<{ deleted: number }>("POST", "/api/jobs/delete-selected", { ids: [job] });

  assert.deepEqual([removed.status, removed.body.deleted], [200, 0]);
  assert.equal(db.getJob(job)?.status, "done");
  assert.equal(db.getJob(job)?.requested_review, "fix");
  assert.equal(db.getJob(job)?.review_pass, earlier);
  assert.deepEqual(fs.readFileSync(outputPath), bytes);
});
