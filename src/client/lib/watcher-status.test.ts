import test from "node:test";
import assert from "node:assert/strict";
import type { WatcherStatus } from "../../shared/watcher";
import { msUntilNextScan } from "./watcher-status";

const NOW = Date.parse("2026-12-03T10:00:00Z");
const MINUTE = 60_000;
const polling = (nextScanAt: string | null): WatcherStatus => ({
  enabled: true,
  running: true,
  fileEvents: "off",
  pollIntervalMinutes: 30,
  nextScanAt,
});

test("the next scan counts down to the time the server reported", () => {
  assert.equal(msUntilNextScan(polling("2026-12-03T10:12:00Z"), NOW), 12 * MINUTE);
});

test("a reported scan time that has passed rolls forward on the same cadence", () => {
  assert.equal(msUntilNextScan(polling("2026-12-03T09:50:00Z"), NOW), 20 * MINUTE);
  assert.equal(msUntilNextScan(polling("2026-12-03T09:00:00Z"), NOW), 30 * MINUTE);
});

test("there is no next scan when nothing is scheduled", () => {
  assert.equal(msUntilNextScan(polling(null), NOW), null);
  assert.equal(msUntilNextScan(undefined, NOW), null);
});
