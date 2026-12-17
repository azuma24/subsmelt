import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { config, db, mediaDir, queue, splitSrt, srtCueTexts, taskId, useConnections } from "./queue-split-harness.js";
import { CORRECTED, flagCue2, listed, outcome, useLlm } from "./queue-review-harness.js";
import { emptyFolderSettings, type ReviewChoice } from "../shared/folder-settings.js";
import type { ReviewMode } from "../shared/review.js";

const { removeFolderSettings, saveFolderSettings } = await import("./folder-settings.js");

async function useFolderReview(t: TestContext, folder: string, reviewPass: ReviewChoice) {
  await saveFolderSettings({ ...emptyFolderSettings(folder), reviewPass }, mediaDir);
  t.after(() => removeFolderSettings(folder));
}

function useGlobalReview(t: TestContext, mode: ReviewMode) {
  config.setSetting("review_pass", mode);
  useConnections("single", [
    { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
  ]);
  t.after(() => config.setSetting("review_pass", "off"));
}

let seq = 0;
function jobIn(t: TestContext, folder: string) {
  fs.mkdirSync(path.join(mediaDir, folder), { recursive: true });
  const name = path.join(mediaDir, folder, `episode-${++seq}`);
  fs.writeFileSync(`${name}.srt`, splitSrt(3), "utf8");
  const job = Number(
    db.createJob({ task_id: taskId, srt_path: `${name}.srt`, output_path: `${name}.spa.srt`, video_path: null })
      .lastInsertRowid,
  );
  t.after(() => db.deleteJob(job));
  return { job, outputPath: `${name}.spa.srt` };
}

test("a job in a folder that sets the review runs it in that folder's mode, the global setting off", async (t) => {
  const llm = useLlm(t, flagCue2);
  useGlobalReview(t, "off");
  const { job, outputPath } = jobIn(t, "Movies/Classics");
  await useFolderReview(t, "Movies", "fix");

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(llm.reviews.length, 1);
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "fix" });
  assert.equal(srtCueTexts(fs.readFileSync(outputPath, "utf8"))[1], CORRECTED);
  assert.equal((await listed(job))?.quality_options.reviewPass, "fix");
});

test("a job in a folder that turns the review off is not reviewed, the global setting on", async (t) => {
  const llm = useLlm(t, flagCue2);
  useGlobalReview(t, "flag");
  await useFolderReview(t, "YouTube", "off");
  const { job } = jobIn(t, "YouTube/Talks");
  const elsewhere = jobIn(t, "Serenity");

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(outcome(job), null);
  assert.deepEqual(outcome(elsewhere.job), { status: "reviewed", mode: "flag" }, "a folder that sets nothing follows");
  assert.equal(llm.reviews.length, 1);
  assert.equal((await listed(job))?.quality_options.reviewPass, "off");
  assert.equal((await listed(elsewhere.job))?.quality_options.reviewPass, "flag");
});
