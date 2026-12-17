import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import {
  CHUNK,
  addJob,
  chatCompletion,
  config,
  db,
  queue,
  splitSrt,
  useConnections,
  useSplitFetch,
  waitFor,
} from "./queue-split-harness.js";

test("queue publishes analysis and out of order completions, then drops live state on stop and resume", async (t) => {
  useConnections("single", [
    { id: "a", label: "A", provider: "local", model: "m", endpoint: "http://a.test/v1", order: 0 },
  ]);
  CHUNK.size = 1;
  config.setSetting("parallel_chunks", "2");
  let analysisStarted = false;
  let resolveAnalysis!: (response: Response) => void;
  const analysis = new Promise<Response>((resolve) => {
    resolveAnalysis = resolve;
  });
  const calls: string[] = [];
  const resumedPreviews: ReturnType<typeof queue.getJobLivePreview>[] = [];
  let resume = false;
  useSplitFetch(t, (info, init) => {
    if (info.kind === "analysis") {
      analysisStarted = true;
      return analysis;
    }
    calls.push(...info.lines);
    if (resume) resumedPreviews.push(queue.getJobLivePreview(id));
    if (resume || info.lines.includes("cue 2")) {
      return chatCompletion(JSON.stringify(info.lines.map((line) => `Z-${line}`)));
    }
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("STOP_REQUESTED")), { once: true });
    });
  });
  const id = addJob({ srtExists: true, outputExists: false });
  fs.writeFileSync(db.getJob(id)!.srt_path, splitSrt(3));
  t.after(() => {
    CHUNK.size = 20;
    config.setSetting("parallel_chunks", "");
    db.deleteJob(id);
  });
  const run = queue.processQueue();
  try {
    await waitFor(() => analysisStarted, "analysis");
    const analyzing = queue.getJobLivePreview(id)!;
    assert.equal(analyzing.stage, "analyzing");
    assert.equal(analyzing.translationElapsedMs, undefined);
    assert.ok(analyzing.lines.every((line) => line.completed === false && line.translated === ""));
    resolveAnalysis(chatCompletion("Summary."));
    await waitFor(() => calls.includes("cue 3"), "out of order chunk completion");
    const live = queue.getJobLivePreview(id)!;
    assert.equal(live.stage, "translating");
    assert.equal(live.completedLines, 1);
    assert.deepEqual(
      live.lines.map((line) => line.completed),
      [false, true, false],
    );
    assert.deepEqual(
      live.lines.map((line) => line.translated),
      ["", "Z-cue 2", ""],
    );
  } finally {
    resolveAnalysis(chatCompletion("Summary."));
    queue.requestStop();
    await run;
  }
  assert.equal(queue.getJobLivePreview(id), undefined);
  resume = true;
  const resumed = queue.processQueue();
  await resumed;
  assert.equal(resumedPreviews[0]?.resumedLines, 1);
  assert.deepEqual(
    resumedPreviews[0]?.lines.map((line) => line.completed),
    [false, true, false],
  );
  assert.equal(db.getJob(id)?.status, "done");
  assert.equal(queue.getJobLivePreview(id), undefined);
});
