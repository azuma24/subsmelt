import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  addJob,
  chatCompletion,
  config,
  db,
  queue,
  useConnections,
  useSplitFetch,
  waitFor,
} from "./queue-split-harness.js";

// The first cue is on screen for half a second, under the 833 ms minimum; the second reads fine.
const SOURCE = "1\n00:00:01,000 --> 00:00:01,500\nhello\n\n2\n00:00:05,000 --> 00:00:07,000\nworld\n";

async function useFinishedJob(t: Parameters<typeof useSplitFetch>[0], setting: "0" | "1") {
  useConnections("single", [
    { id: "a", label: "A", provider: "local", model: "m", endpoint: "http://a.test/v1", order: 0 },
  ]);
  config.setSetting("quality_checks", setting);
  t.after(() => config.setSetting("quality_checks", "0"));
  useSplitFetch(t, (info) =>
    info.kind === "analysis"
      ? chatCompletion("Summary.")
      : chatCompletion(JSON.stringify(info.lines.map((line) => `Z-${line}`))),
  );
  const job = addJob({ srtExists: true, outputExists: false });
  fs.writeFileSync(db.getJob(job)!.srt_path, SOURCE, "utf8");
  await queue.processQueue();
  await waitFor(() => !queue.isQueueRunning(), "the queue to stop");
  const row = db.getJob(job)!;
  assert.equal(row.status, "done", row.error ?? "");
  return job;
}

test("a finished job counts the quality flags in its output while quality checks are on", async (t) => {
  const job = await useFinishedJob(t, "1");
  assert.equal(db.getJob(job)?.quality_flags, 1);
  assert.equal(db.getJobsForList().find((row) => row.id === job)?.quality_flags, 1, "the job list carries the count");

  db.resetJob(job);
  assert.equal(db.getJob(job)?.quality_flags, null, "a retried job drops the count of its old output");
});

test("a finished job stores no quality count while quality checks are off", async (t) => {
  const job = await useFinishedJob(t, "0");
  assert.equal(db.getJob(job)?.quality_flags, null);
});
