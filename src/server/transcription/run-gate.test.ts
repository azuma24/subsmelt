import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Its own file: cancelled runs elsewhere hold the GPU gate for minutes in-process.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-run-gate-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = path.join(root, "media");
fs.mkdirSync(process.env.MEDIA_DIR, { recursive: true });

const { setSettings } = await import("../config.js");
const { holdQueueStart, isQueueStartHeld } = await import("../gpu-gate.js");
const { withTranscriptionRun } = await import("./runtime.js");

/** A run that holds its slot and the GPU until `release` is called. */
function heldRun(runId: string) {
  let release!: () => void;
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const done = withTranscriptionRun(runId, undefined, (run) =>
    run.withGpu(() => {
      entered();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    }),
  );
  return { inside, done, release: () => release() };
}

test("a translation start held while a transcription used the shared GPU begins when that run ends", async () => {
  setSettings({ gpu_shared: "1" });
  const run = heldRun("held.mkv");
  await run.inside;
  // What a Start Queue does while Whisper holds the shared GPU.
  holdQueueStart(undefined);
  assert.equal(isQueueStartHeld(), true);

  run.release();
  await run.done;
  assert.equal(isQueueStartHeld(), false);
});

test("a run waits for a free transcription slot", async () => {
  setSettings({ gpu_shared: "0" });
  const first = heldRun("first.mkv");
  await first.inside;
  const second = heldRun("second.mkv");
  let secondStarted = false;
  void second.inside.then(() => {
    secondStarted = true;
  });

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(secondStarted, false, "the second run must not start while the slot is taken");

  first.release();
  await first.done;
  await second.inside;
  second.release();
  await second.done;
});
