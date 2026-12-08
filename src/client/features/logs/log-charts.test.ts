import test from "node:test";
import assert from "node:assert/strict";
import type { LogBucket, LogProblem } from "../../types";
import {
  activeBucketIndex,
  applyPick,
  categorySegments,
  changeAgainst,
  EMPTY_LOG_FILTER,
  stackColumns,
} from "./log-charts";

const counts = (error: number, warn: number, info: number) => ({ error, warn, info, total: error + warn + info });

test("columns stack error at the baseline, then warn, then info, with a 2px gap between", () => {
  const [busy, quiet] = stackColumns([counts(2, 0, 2), counts(0, 0, 0)], {
    left: 40,
    plotWidth: 200,
    baseline: 100,
    plotHeight: 100,
    top: 4,
  });

  assert.deepEqual(busy.segments, [
    { level: "error", y: 50, height: 50, roundTop: false },
    { level: "info", y: 0, height: 48, roundTop: true },
  ]);
  assert.equal(busy.width, 24);
  assert.equal(busy.x, 40 + 50 - 12);
  assert.equal(quiet.x, 40 + 150 - 12);
  assert.deepEqual(quiet.segments, []);
});

test("a single count still shows as a visible sliver", () => {
  const [column] = stackColumns([counts(1, 0, 0)], {
    left: 0,
    plotWidth: 10,
    baseline: 100,
    plotHeight: 100,
    top: 1000,
  });

  assert.deepEqual(column.segments, [{ level: "error", y: 99, height: 1, roundTop: true }]);
});

test("category segments are measured against the busiest category", () => {
  assert.deepEqual(categorySegments(counts(1, 1, 2), 8), [
    { level: "error", widthPct: 12.5 },
    { level: "warn", widthPct: 12.5 },
    { level: "info", widthPct: 25 },
  ]);
  assert.deepEqual(categorySegments(counts(0, 0, 8), 8), [{ level: "info", widthPct: 100 }]);
});

test("the change against the previous period is a rounded percentage, or new when nothing came before", () => {
  assert.deepEqual(changeAgainst(14, 10), { direction: "up", pct: 40 });
  assert.deepEqual(changeAgainst(5, 10), { direction: "down", pct: 50 });
  assert.deepEqual(changeAgainst(10, 10), { direction: "flat", pct: 0 });
  assert.deepEqual(changeAgainst(3, 0), { direction: "up", pct: null });
  assert.deepEqual(changeAgainst(0, 0), { direction: "flat", pct: 0 });
});

const bucket: LogBucket = { start: "2026-12-02T10:00:00.000Z", end: "2026-12-02T11:00:00.000Z", ...counts(1, 0, 0) };
const problem: LogProblem = {
  level: "warn",
  pattern: "Queue stalled for #s",
  sample: "Queue stalled for 40s",
  category: "queue",
  count: 2,
  lastSeen: "2026-12-02T10:00:00.000Z",
};

test("clicking a time bar narrows the list to that bar's time, and clicking it again lets go", () => {
  const picked = applyPick(EMPTY_LOG_FILTER, { kind: "bucket", bucket });
  assert.deepEqual(picked.slice, { from: bucket.start, to: bucket.end });

  assert.equal(applyPick(picked, { kind: "bucket", bucket }).slice, null);
});

test("clicking a category bar sets the category filter, and clicking it again clears it", () => {
  const picked = applyPick({ ...EMPTY_LOG_FILTER, level: "error" }, { kind: "category", category: "translate" });
  assert.deepEqual(picked, { ...EMPTY_LOG_FILTER, level: "error", category: "translate" });

  assert.equal(applyPick(picked, { kind: "category", category: "translate" }).category, "");
});

test("clicking a problem filters to its message and level", () => {
  const picked = applyPick(EMPTY_LOG_FILTER, { kind: "problem", problem });
  assert.deepEqual(picked, {
    ...EMPTY_LOG_FILTER,
    level: "warn",
    problem: { pattern: "Queue stalled for #s", sample: "Queue stalled for 40s" },
  });

  assert.deepEqual(applyPick(picked, { kind: "problem", problem }), { ...EMPTY_LOG_FILTER, level: "warn" });
});

test("a bar picked on a wider range is dropped when the range has fewer bars", () => {
  assert.equal(activeBucketIndex(20, 7), null);
  assert.equal(activeBucketIndex(6, 7), 6);
  assert.equal(activeBucketIndex(null, 7), null);
});
