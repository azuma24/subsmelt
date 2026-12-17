import "../scratch-state.fixtures.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  getJobLivePreview,
  registerAbort,
  releaseJob,
  resetRunState,
  setJobAnalyzing,
  setJobReviewing,
  setJobSubtitle,
} from "../queue/state.js";
import { saveCueProgress } from "./cue-progress.js";
import { SubtitleTranslation } from "./subtitle-translation.js";

function subtitle(t: TestContext, resumeKey?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-live-preview-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srtPath = path.join(dir, "source.srt");
  const outputPath = path.join(dir, "target.srt");
  fs.writeFileSync(
    srtPath,
    Array.from({ length: 3 }, (_, i) => `${i + 1}\n00:00:01,009 --> 00:00:02,007\ncue ${i + 1}\n`).join("\n"),
  );
  return { subtitle: SubtitleTranslation.open({ srtPath, outputPath, resumeKey }), outputPath };
}

test("live cues explicitly complete out of order, including unchanged and leftover text", (t) => {
  const { subtitle: live } = subtitle(t);
  live.cues[0].data!.translatedText = "placeholder";
  assert.deepEqual(
    live.preview().lines.map((line) => line.translated),
    ["", "", ""],
  );
  live.keep(2, "cue 3");
  assert.deepEqual(
    live.preview().lines.map((line) => line.completed),
    [false, false, true],
  );
  assert.equal(live.preview().completedLines, 1);
  assert.equal(live.preview().lines[2].translated, "cue 3");
  assert.equal(live.preview().lines[0].start, 1009);
  live.completeLeftover(1, "cue 2", { keptSource: true, untranslated: false });
  live.completeLeftover(1, "new cue 2", { keptSource: false, untranslated: false });
  assert.equal(live.preview().completedLines, 2);
  assert.deepEqual(
    live.preview().lines.map((line) => line.completed),
    [false, true, true],
  );
  live.keep(0, "translated cue 1");
  live.rewrite("translatedText", (text) => text.replace("translated", "corrected"));
  assert.equal(live.preview().lines[0].translated, "corrected cue 1");
});

test("restored cues keep exact membership and the clock counts only this run's translation", (t) => {
  const { subtitle: live, outputPath } = subtitle(t, "same-work");
  saveCueProgress(outputPath, "same-work", new Map([[2, "restored cue 3"]]));
  const now = Date.now;
  let time = 1000;
  Date.now = () => time;
  t.after(() => {
    Date.now = now;
  });
  assert.equal(live.preview().translationElapsedMs, undefined);
  time = 10000;
  live.startTranslation();
  live.resume(
    live.cues.map((cue) => [cue]),
    live.sources().texts,
  );
  time = 12500;
  assert.equal(live.preview().translationElapsedMs, 2500);
  assert.equal(live.preview().resumedLines, 1);
  assert.deepEqual(
    live.preview().lines.map((line) => line.completed),
    [false, false, true],
  );
  live.finishTranslation();
  time = 30000;
  assert.equal(live.preview().stage, "finalizing");
  assert.equal(live.preview().translationElapsedMs, 2500);
  const fresh = subtitle(t).subtitle;
  assert.equal(fresh.preview().resumedLines, 0);
  assert.equal(fresh.preview().translationElapsedMs, undefined);
  assert.deepEqual(
    fresh.preview().lines.map((line) => line.completed),
    [false, false, false],
  );
});

test("the owning run controls live stages and cleanup cannot remove a newer run", (t) => {
  t.after(resetRunState);
  const live = subtitle(t).subtitle;
  const old = new AbortController();
  const owner = new AbortController();
  registerAbort(1, old);
  setJobSubtitle(1, old, live);
  setJobAnalyzing(1, true);
  assert.equal(getJobLivePreview(1)?.stage, "analyzing");
  assert.equal(getJobLivePreview(1)?.translationElapsedMs, undefined);
  setJobAnalyzing(1, false);
  live.startTranslation();
  assert.equal(getJobLivePreview(1)?.stage, "translating");
  live.finishTranslation();
  setJobReviewing(1, true);
  assert.equal(getJobLivePreview(1)?.stage, "reviewing");
  setJobReviewing(1, false);
  assert.equal(getJobLivePreview(1)?.stage, "finalizing");
  registerAbort(1, owner);
  assert.equal(getJobLivePreview(1), undefined);
  setJobSubtitle(1, old, live);
  assert.equal(getJobLivePreview(1), undefined);
  setJobSubtitle(1, owner, live);
  releaseJob(1, old);
  assert.equal(getJobLivePreview(1)?.stage, "finalizing");
  releaseJob(1, owner);
  assert.equal(getJobLivePreview(1), undefined);
  registerAbort(1, owner);
  setJobSubtitle(1, owner, live);
  resetRunState();
  assert.equal(getJobLivePreview(1), undefined);
});
