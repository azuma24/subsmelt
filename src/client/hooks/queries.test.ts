import test from "node:test";
import assert from "node:assert/strict";
import { transcriptionWorkPollMs } from "./queries.js";

test("transcription work is polled every 1.5 s while any item is queued or running", () => {
  for (const status of ["queued", "running"]) {
    assert.equal(transcriptionWorkPollMs([{ status: "succeeded" }, { status }], true), 1_500, status);
  }
});

test("an idle work list is left to live updates, and polled every 1.5 s without them", () => {
  const idle = [{ status: "succeeded" }, { status: "failed" }, { status: "cancelled" }];
  assert.equal(transcriptionWorkPollMs(idle, true), 60_000);
  assert.equal(transcriptionWorkPollMs([], true), 60_000);
  assert.equal(transcriptionWorkPollMs(undefined, true), 60_000);
  assert.equal(transcriptionWorkPollMs(idle, false), 1_500);
});
