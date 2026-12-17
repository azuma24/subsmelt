import test from "node:test";
import assert from "node:assert/strict";
import { logClockTime } from "./log-time";

// Built from local parts, so the expectations hold in any time zone.
const now = new Date(2026, 11, 2, 23, 0, 0);

test("an entry from today shows only its local time", () => {
  assert.equal(logClockTime(new Date(2026, 11, 2, 22, 34, 59).toISOString(), "en", now), "22:34:59");
  assert.equal(logClockTime(new Date(2026, 11, 2, 0, 0, 1).toISOString(), "en", now), "00:00:01");
});

test("an entry from another day shows its date before the time", () => {
  assert.equal(logClockTime(new Date(2026, 11, 1, 22, 34, 59).toISOString(), "en", now), "Dec 1, 22:34:59");
  assert.equal(logClockTime(new Date(2026, 10, 25, 9, 5, 0).toISOString(), "en", now), "Nov 25, 09:05:00");
});

test("the format follows the UI language", () => {
  assert.equal(logClockTime(new Date(2026, 11, 1, 22, 34, 59).toISOString(), "de", now), "1. Dez., 22:34:59");
});
