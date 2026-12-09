import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { config, db, queue, waitFor } from "./queue-split-harness.js";
import {
  api,
  flagLine,
  listed,
  preview,
  reviewed,
  reviewNow,
  useLlm,
  useTranslatedJob,
} from "./queue-review-harness.js";
import { tallyOf } from "../shared/quality.js";

function useQualityChecks(t: TestContext) {
  config.setSetting("quality_checks", "1");
  t.after(() => config.setSetting("quality_checks", "0"));
}

/** The count the preview finds in the file as it is now. */
async function previewTally(job: number) {
  const report = (await preview(job)).quality;
  assert.ok(report?.status === "checked");
  return tallyOf(report.counts);
}

const flagFirstTwo = (lines: { index: number }[]) =>
  lines.flatMap((line) => (line.index <= 2 ? [flagLine(line.index)] : []));

test("a translation finished with the quality checks on is listed with the count its preview shows", async (t) => {
  useQualityChecks(t);
  useLlm(t, () => []);
  const { job } = await useTranslatedJob(t);

  const tally = (await listed(job))?.quality_tally;
  assert.ok(tally && tally.flagged > 0, "every cue of the fixture starts together with the next");
  assert.deepEqual(tally, await previewTally(job));
});

test("with the checks off nothing is counted or listed, and turning them on counts the file in the background", async (t) => {
  useLlm(t, () => []);
  const { job } = await useTranslatedJob(t);
  assert.equal((await listed(job))?.quality_tally, null);
  assert.equal(db.getJob(job)?.quality_flagged, null, "nothing is counted while the checks are off");

  useQualityChecks(t);
  assert.equal((await listed(job))?.quality_tally, null, "the first list after turning them on has no count yet");
  await waitFor(() => db.getJob(job)?.quality_flagged !== null, "the background count");
  assert.deepEqual((await listed(job))?.quality_tally, await previewTally(job));

  config.setSetting("quality_checks", "0");
  assert.equal((await listed(job))?.quality_tally, null, "a stored count is not listed once the checks are off");
});

test("open review flags leave the list's count when dismissed or applied, and stay while a review waits or runs", async (t) => {
  useQualityChecks(t);
  const llm = useLlm(t, flagFirstTwo);
  const { job } = await useTranslatedJob(t);
  await reviewed(job, "flag");
  const before = await listed(job);
  assert.equal(before?.open_review_flags, 2);

  let release = () => {};
  llm.gate = new Promise((resolve) => {
    release = resolve;
  });
  assert.equal((await reviewNow(job, "flag")).status, 200);
  await waitFor(() => llm.reviews.length === 2, "the second review to read the file");
  const reviewing = await listed(job);
  assert.deepEqual(
    [reviewing?.status, reviewing?.review_state, reviewing?.open_review_flags, reviewing?.quality_tally],
    ["done", "running", 2, before?.quality_tally],
  );
  release();
  await waitFor(() => db.getJob(job)?.requested_review === null && !queue.isQueueRunning(), "the review to finish");

  assert.equal((await api("PUT", `/api/jobs/${job}/review-flags/1`, { dismissed: true })).status, 200);
  assert.equal((await listed(job))?.open_review_flags, 1);
  assert.equal((await api("POST", `/api/jobs/${job}/review-flags/2/apply`)).status, 200);
  const applied = await listed(job);
  assert.equal(applied?.open_review_flags, 0);
  assert.deepEqual(applied?.quality_tally, await previewTally(job), "Apply recounts the line it wrote");
});

test("a fix-mode Review now recounts the file it corrected", async (t) => {
  useQualityChecks(t);
  useLlm(t, (lines) =>
    lines.flatMap((line) =>
      line.index === 1 ? [flagLine(1, "Z-cue 1 now reads as a line far too long for a single row of text")] : [],
    ),
  );
  const { job } = await useTranslatedJob(t);
  const translated = (await listed(job))?.quality_tally;
  await reviewed(job, "fix");

  const corrected = (await listed(job))?.quality_tally;
  assert.notDeepEqual(corrected, translated, "the corrected line is too long for one row");
  assert.deepEqual(corrected, await previewTally(job));
});
