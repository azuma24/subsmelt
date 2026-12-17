import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { config, db, queue, srtCueTexts, taskId, waitFor } from "./queue-split-harness.js";
import {
  api,
  flagCue2,
  flagLine,
  flagRows,
  listed,
  outcome,
  preview,
  reviewed,
  reviewNow,
  usageKinds,
  useLlm,
  useTranslatedJob,
} from "./queue-review-harness.js";

const batches = await import("./translation-batches.js");

const reviewWaits = (job: number) => db.getJob(job)?.requested_review !== null;
const flaggedLines = async (job: number) => ((await preview(job)).review?.flags ?? []).map((flag) => flag.index);

/** Puts the job in a folder translation of its own, as Translate folder does. */
function inBatch(job: number): number {
  const batch = batches.createBatch({ folder: "Serenity", scope: "folder", taskId: Number(taskId) });
  db.default.prepare("UPDATE jobs SET batch_id = ? WHERE id = ?").run(batch, job);
  return batch;
}

test("cancelling the folder translation a finished job came from keeps the job, its flags and its queued review", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  const batch = inBatch(job);
  assert.equal(db.requestJobReview(job, "flag"), 1);

  assert.deepEqual(batches.applyBatchAction(batch, "cancel"), { kind: "changed", state: "cancelled" });

  assert.equal((await listed(job))?.status, "done");
  assert.deepEqual(await flaggedLines(job), [2]);
  assert.ok(fs.existsSync(outputPath));
  assert.ok(reviewWaits(job), "the review asked for by hand still waits");
});

test("a review asked for by hand runs while the job's folder translation is paused", async (t) => {
  useLlm(t, flagCue2);
  const { job } = await useTranslatedJob(t);
  const batch = inBatch(job);
  assert.equal(batches.applyBatchAction(batch, "pause").kind, "changed");

  await reviewed(job, "flag");

  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag" });
  assert.deepEqual(await flaggedLines(job), [2]);
});

const REPLACED_SOURCE =
  "1\n00:02:00,000 --> 00:02:01,000\nanother film\n\n2\n00:02:05,000 --> 00:02:06,000\nentirely\n";

for (const when of ["before", "during"]) {
  test(`changing only the source text ${when} Review now prevents stale fixes`, async (t) => {
    const llm = useLlm(t, flagCue2);
    const { job, outputPath } = await useTranslatedJob(t);
    const { srt_path: source, source_digest: digest } = db.getJob(job)!;
    assert.ok(digest);
    assert.ok(!Object.hasOwn((await listed(job))!, "source_digest"));
    const bytes = fs.readFileSync(outputPath);
    const edit = () => fs.writeFileSync(source, fs.readFileSync(source, "utf8").replace("cue 2", "other dialogue"));
    if (when === "before") edit();
    else
      llm.answer = (lines) => {
        edit();
        return flagCue2(lines);
      };
    await reviewed(job, "fix");
    assert.equal(llm.reviews.length, when === "before" ? 0 : 1);
    assert.deepEqual(fs.readFileSync(outputPath), bytes);
    assert.deepEqual(outcome(job), { status: "skipped", reason: "source_changed" });
    assert.deepEqual(flagRows(job), []);
  });
}

test("Review now still checks translations from before source digests were recorded", async (t) => {
  useLlm(t, flagCue2);
  const { job } = await useTranslatedJob(t);
  db.updateJob(job, { source_digest: null });
  await reviewed(job, "flag");
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag" });
  assert.deepEqual(await flaggedLines(job), [2]);
});

test("a review does not run against a source that is no longer the one translated, and the earlier flags stay", async (t) => {
  const llm = useLlm(t, (lines) => lines.map((line) => flagLine(line.index)));
  const { job, outputPath } = await useTranslatedJob(t);
  const { srt_path: srtPath } = db.getJob(job)!;
  llm.answer = flagCue2;
  await reviewed(job, "flag");
  const bytes = fs.readFileSync(outputPath);
  const asked = llm.reviews.length;
  fs.writeFileSync(srtPath, REPLACED_SOURCE, "utf8");
  llm.answer = (lines) => lines.map((line) => flagLine(line.index));

  await reviewed(job, "fix");

  assert.equal(llm.reviews.length, asked, "the LLM is not asked");
  assert.deepEqual(fs.readFileSync(outputPath), bytes);
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag", retry: "source_changed" });
  assert.deepEqual(flagRows(job), [{ cue_index: 2, dismissed: 0 }]);
});

test("a first review against a replaced source is recorded as skipped for that reason", async (t) => {
  useLlm(t, (lines) => lines.map((line) => flagLine(line.index)));
  const { job, outputPath } = await useTranslatedJob(t);
  const bytes = fs.readFileSync(outputPath);
  fs.writeFileSync(db.getJob(job)!.srt_path, REPLACED_SOURCE, "utf8");

  await reviewed(job, "fix");

  assert.deepEqual(fs.readFileSync(outputPath), bytes);
  assert.deepEqual(outcome(job), { status: "skipped", reason: "source_changed" });
});

test("a review that gets no usable answer leaves the earlier flags, a dismissed one included, and says why", async (t) => {
  const llm = useLlm(t, (lines) => lines.flatMap((line) => (line.index <= 2 ? [flagLine(line.index)] : [])));
  const { job } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  assert.equal((await api("PUT", `/api/jobs/${job}/review-flags/1`, { dismissed: true })).status, 200);
  llm.answer = () => "no JSON here";

  await reviewed(job, "flag");

  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag", retry: "no_answer" });
  assert.deepEqual(flagRows(job), [
    { cue_index: 1, dismissed: 1 },
    { cue_index: 2, dismissed: 0 },
  ]);
});

test("a review that reaches only part of the file replaces the flags of the lines it read and keeps the rest", async (t) => {
  const flagged = new Set([2, 43]);
  const llm = useLlm(t, (lines) => lines.flatMap((line) => (flagged.has(line.index) ? [flagLine(line.index)] : [])));
  const { job } = await useTranslatedJob(t, 45);
  await reviewed(job, "flag");
  assert.deepEqual(await flaggedLines(job), [2, 43]);
  assert.equal((await api("PUT", `/api/jobs/${job}/review-flags/43`, { dismissed: true })).status, 200);
  llm.answer = (lines) => (lines.some((line) => line.index > 40) ? "no JSON here" : [flagLine(5)]);

  await reviewed(job, "flag");

  assert.deepEqual(outcome(job), {
    status: "reviewed",
    mode: "flag",
    gap: { lines: 5, of: 45, reason: "no_answer" },
  });
  assert.deepEqual(flagRows(job), [
    { cue_index: 5, dismissed: 0 },
    { cue_index: 43, dismissed: 1 },
  ]);
});

test("a task moved to another language treats a job queued for review as the finished job it is", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  assert.equal(db.requestJobReview(job, "flag"), 1);
  const renamed: string[] = [];

  const moved = db.default.transaction(() => {
    const result = db.moveTaskJobsToNewLanguage(db.getJob(job)!.task_id, (row) => {
      renamed.push(row.output_path);
      return `${row.output_path}.moved`;
    });
    // The harness's other jobs keep their task: only what the move decided is read.
    throw Object.assign(new Error("rollback"), { result });
  });
  const result = (() => {
    try {
      return moved();
    } catch (error) {
      return (error as { result: { dropped: number; movedFrom: string[] } }).result;
    }
  })();

  assert.ok(!renamed.includes(outputPath), "its output keeps its name");
  assert.ok(!result.movedFrom.includes(outputPath));
  assert.ok(result.dropped >= 1);
});

test("a file waiting for its review, or under review, is listed as the finished translation it is", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  config.setSetting("quality_checks", "1");
  t.after(() => config.setSetting("quality_checks", "0"));
  assert.equal(db.requestJobReview(job, "flag"), 1);

  const waiting = await listed(job);
  assert.deepEqual([waiting?.status, waiting?.review_state], ["done", "queued"]);
  const waitingPreview = await preview(job);
  assert.deepEqual(
    waitingPreview.review?.flags.map((flag) => flag.index),
    [2],
  );
  assert.ok(waitingPreview.quality, "the preview keeps its quality report");

  llm.stall = () => true;
  void queue.processQueue([job]);
  await waitFor(() => llm.reviews.length === 2, "the review to start");
  const running = await listed(job);
  assert.deepEqual([running?.status, running?.review_state], ["done", "running"]);
  assert.notEqual(running?.reviewing_since, null);
  assert.deepEqual(flagRows(job), [{ cue_index: 2, dismissed: 0 }], "claiming the review keeps the earlier flags");
  const runningPreview = await preview(job);
  assert.deepEqual(
    runningPreview.review?.flags.map((flag) => flag.index),
    [2],
  );
  assert.ok(runningPreview.quality);

  assert.equal((await api("DELETE", `/api/jobs/${job}/review`)).status, 200);
  await waitFor(() => !queue.isQueueRunning(), "the queue to finish");
  const after = await listed(job);
  assert.deepEqual([after?.status, after?.review_state, after?.requested_review], ["done", null, null]);
});

test("a review that starts keeps the earlier flags until it records its own", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  llm.stall = () => true;
  assert.equal(db.requestJobReview(job, "flag"), 1);

  void queue.processQueue([job]);
  await waitFor(() => llm.reviews.length === 2, "the review to start");

  assert.deepEqual(flagRows(job), [{ cue_index: 2, dismissed: 0 }]);
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag" });
});

test("Cancel takes a waiting review away and leaves the job, its file and its flags", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  const bytes = fs.readFileSync(outputPath);
  assert.equal(db.requestJobReview(job, "fix"), 1);

  assert.equal((await api("DELETE", `/api/jobs/${job}/review`)).status, 200);

  const after = await listed(job);
  assert.deepEqual([after?.status, after?.review_state], ["done", null]);
  assert.deepEqual(fs.readFileSync(outputPath), bytes);
  assert.deepEqual(await flaggedLines(job), [2]);
  assert.equal((await api("DELETE", `/api/jobs/${job}/review`)).status, 409);
});

test("a stopped review changes neither the translation's duration, its start time, nor its token counts", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t, 45);
  db.default
    .prepare("UPDATE jobs SET started_at = '2026-01-02 03:04:05', duration_seconds = 321 WHERE id = ?")
    .run(job);
  const figures = () => {
    const row = db.getJob(job)!;
    return [
      row.started_at,
      row.duration_seconds,
      row.input_tokens,
      row.output_tokens,
      row.total_cues,
      row.completed_cues,
    ];
  };
  const before = figures();
  llm.stall = (lines) => lines.some((line) => line.index === 41);
  config.setSetting("review_pass", "flag");
  assert.equal((await reviewNow(job)).status, 200);
  await waitFor(() => llm.reviews.length === 2, "the second batch to stall");

  queue.requestStop();
  await waitFor(() => !queue.isQueueRunning(), "the queue to stop");

  assert.deepEqual(figures(), before);
  assert.ok(reviewWaits(job), "the stopped review waits to go on");
  assert.ok(fs.existsSync(`${outputPath}.part.json`), "a stopped review keeps what it read");

  llm.stall = undefined;
  await queue.processQueue([job]);
  assert.deepEqual(figures(), before);
  assert.equal(usageKinds(job).filter((kind) => kind === "review").length, 2, "the review's requests count in Usage");
  assert.ok(!fs.existsSync(`${outputPath}.part.json`));
});

test("a cancelled review leaves no progress file beside the subtitle", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t, 45);
  llm.stall = (lines) => lines.some((line) => line.index === 41);
  config.setSetting("review_pass", "flag");
  assert.equal((await reviewNow(job)).status, 200);
  await waitFor(() => llm.reviews.length === 2, "the second batch to stall");
  assert.ok(fs.existsSync(`${outputPath}.part.json`));

  assert.equal((await api("DELETE", `/api/jobs/${job}/review`)).status, 200);
  await waitFor(() => !queue.isQueueRunning(), "the queue to finish");

  assert.ok(!fs.existsSync(`${outputPath}.part.json`));
  assert.equal((await listed(job))?.status, "done");
});

test("fix mode writes a correction only on a line that still reads what the review read", async (t) => {
  const llm = useLlm(t, (lines) => lines.flatMap((line) => (line.index <= 2 ? [flagLine(line.index)] : [])));
  const { job, outputPath } = await useTranslatedJob(t);
  let release = () => {};
  llm.gate = new Promise((resolve) => {
    release = resolve;
  });
  config.setSetting("review_pass", "fix");
  assert.equal((await reviewNow(job, "fix")).status, 200);
  await waitFor(() => llm.reviews.length === 1, "the review to read the file");
  fs.writeFileSync(
    outputPath,
    fs.readFileSync(outputPath, "utf8").replace("Z-cue 2", "Z-cue 2 by another hand"),
    "utf8",
  );

  release();
  await waitFor(() => !reviewWaits(job) && !queue.isQueueRunning(), "the review to finish");

  assert.deepEqual(srtCueTexts(fs.readFileSync(outputPath, "utf8")), [
    "Z-cue 1 corregido",
    "Z-cue 2 by another hand",
    "Z-cue 3",
  ]);
  assert.deepEqual(
    ((await preview(job)).review?.flags ?? []).map((flag) => [flag.index, flag.applied]),
    [
      [1, true],
      [2, false],
    ],
  );
});

test("a review that fails ends with the job done, not failed, and its translation in place", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  const bytes = fs.readFileSync(outputPath);
  assert.equal(db.requestJobReview(job, "flag"), 1);
  fs.rmSync(outputPath);

  await queue.processQueue([job]);
  fs.writeFileSync(outputPath, bytes);

  const after = await listed(job);
  assert.deepEqual([after?.status, after?.error, after?.requested_review], ["done", null, null]);
});

test("Re-translate on a job queued for review drops the review and translates", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job } = await useTranslatedJob(t);
  assert.equal(db.requestJobReview(job, "flag"), 1);
  const translated = llm.translated.length;

  assert.equal(db.forceJob(job), 1);

  assert.equal(db.getJob(job)?.requested_review, null);
  assert.equal(db.getJob(job)?.status, "pending");
  await queue.processQueue([job]);
  assert.equal(llm.translated.length, translated + 3);
  assert.equal(llm.reviews.length, 0);
});

test("Review now is refused while another job holds the output file", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = await useTranslatedJob(t);
  const other = Number(
    db.createJob({
      task_id: Number(taskId),
      srt_path: `${outputPath}.other.srt`,
      output_path: outputPath,
      video_path: null,
    }).lastInsertRowid,
  );
  t.after(() => db.default.prepare("DELETE FROM jobs WHERE id = ?").run(other));
  db.default.prepare("UPDATE jobs SET output_claim = NULL WHERE id = ?").run(job);
  db.default.prepare("UPDATE jobs SET status = 'translating' WHERE id = ?").run(other);
  assert.ok(db.claimJobOutput(other, outputPath));

  const refused = await reviewNow(job);

  assert.deepEqual([refused.status, refused.body.code], [409, "output_in_use"]);
  assert.equal(db.getJob(job)?.requested_review, null);
});
