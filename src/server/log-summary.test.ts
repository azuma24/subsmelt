import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// db.ts opens its database at import, so point DATA_DIR at a scratch folder first.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-log-summary-"));
const { default: db } = await import("./db.js");
const { buildLogSummary } = await import("./log-summary.js");

const now = new Date("2026-12-02T10:30:00.000Z");
const insert = db.prepare("INSERT INTO logs (timestamp, level, category, message) VALUES (?, ?, ?, ?)");
const seed = (rows: Array<[timestamp: string, level: string, category: string, message: string]>) => {
  db.prepare("DELETE FROM logs").run();
  for (const row of rows) insert.run(...row);
};

test("24h counts each level per hour, the current hour last", () => {
  seed([
    ["2026-12-01T10:59:59.000Z", "info", "system", "just before the range"],
    ["2026-12-01T11:00:00.000Z", "error", "queue", "Queue run failed"],
    ["2026-12-02T09:59:00.000Z", "info", "scan", "Scan finished"],
    ["2026-12-02T10:05:00.000Z", "error", "translate", "Translation failed"],
    ["2026-12-02T10:10:00.000Z", "warn", "translate", "Slow reply"],
  ]);

  const summary = buildLogSummary("24h", now);

  assert.equal(summary.bucket, "hour");
  assert.equal(summary.buckets.length, 24);
  assert.deepEqual(summary.buckets[0], {
    start: "2026-12-01T11:00:00.000Z",
    end: "2026-12-01T12:00:00.000Z",
    error: 1,
    warn: 0,
    info: 0,
    total: 1,
  });
  assert.deepEqual(summary.buckets[22], {
    start: "2026-12-02T09:00:00.000Z",
    end: "2026-12-02T10:00:00.000Z",
    error: 0,
    warn: 0,
    info: 1,
    total: 1,
  });
  assert.deepEqual(summary.buckets[23], {
    start: "2026-12-02T10:00:00.000Z",
    end: "2026-12-02T11:00:00.000Z",
    error: 1,
    warn: 1,
    info: 0,
    total: 2,
  });
  assert.equal(summary.from, "2026-12-01T11:00:00.000Z");
  assert.equal(summary.to, "2026-12-02T11:00:00.000Z");
  assert.deepEqual(summary.totals, { error: 2, warn: 1, info: 1, total: 4 });
  assert.deepEqual(summary.previous, { error: 0, warn: 0, info: 1, total: 1 });
});

test("7d counts per UTC day, ranks categories by volume and groups repeated problems", () => {
  seed([
    ["2026-11-25T23:59:59.000Z", "error", "translate", "Translation failed for /media/Old/S01E01.srt: 500"],
    ["2026-11-26T08:00:00.000Z", "error", "translate", "Translation failed for /media/Serenity/S01E01.srt: 429"],
    ["2026-11-30T08:00:00.000Z", "error", "translate", "Translation failed for /media/Anchor/S01E02.srt: 429"],
    ["2026-12-02T08:00:00.000Z", "error", "translate", "Translation failed for /media/Anchor/S01E03.srt: 503"],
    ["2026-12-01T08:00:00.000Z", "warn", "queue", "Queue stalled for 12s"],
    ["2026-12-02T09:00:00.000Z", "warn", "queue", "Queue stalled for 40s"],
    ["2026-12-02T09:30:00.000Z", "warn", "scan", "Could not read folder"],
    ["2026-12-02T09:00:00.000Z", "info", "scan", "Scan finished"],
    ["2026-12-02T09:01:00.000Z", "info", "scan", "Scan finished"],
    ["2026-12-02T09:02:00.000Z", "info", "scan", "Scan finished"],
  ]);

  const summary = buildLogSummary("7d", now);

  assert.equal(summary.bucket, "day");
  assert.deepEqual(
    summary.buckets.map((b) => [b.start.slice(0, 10), b.error, b.warn, b.info]),
    [
      ["2026-11-26", 1, 0, 0],
      ["2026-11-27", 0, 0, 0],
      ["2026-11-28", 0, 0, 0],
      ["2026-11-29", 0, 0, 0],
      ["2026-11-30", 1, 0, 0],
      ["2026-12-01", 0, 1, 0],
      ["2026-12-02", 1, 2, 3],
    ],
  );
  assert.deepEqual(summary.totals, { error: 3, warn: 3, info: 3, total: 9 });
  assert.deepEqual(summary.previous, { error: 1, warn: 0, info: 0, total: 1 });
  assert.deepEqual(summary.categories, [
    { category: "scan", error: 0, warn: 1, info: 3, total: 4 },
    { category: "translate", error: 3, warn: 0, info: 0, total: 3 },
    { category: "queue", error: 0, warn: 2, info: 0, total: 2 },
  ]);
  assert.deepEqual(summary.problems, [
    {
      level: "error",
      pattern: "Translation failed for <path>: #",
      sample: "Translation failed for /media/Anchor/S01E03.srt: 503",
      category: "translate",
      count: 3,
      lastSeen: "2026-12-02T08:00:00.000Z",
    },
    {
      level: "warn",
      pattern: "Queue stalled for #s",
      sample: "Queue stalled for 40s",
      category: "queue",
      count: 2,
      lastSeen: "2026-12-02T09:00:00.000Z",
    },
    {
      level: "warn",
      pattern: "Could not read folder",
      sample: "Could not read folder",
      category: "scan",
      count: 1,
      lastSeen: "2026-12-02T09:30:00.000Z",
    },
  ]);
});

test("problems stop at eight", () => {
  seed(
    Array.from({ length: 10 }, (_, i) => [
      "2026-12-02T09:00:00.000Z",
      "error",
      "system",
      `Failure kind ${"x".repeat(i)}`,
    ]),
  );

  assert.equal(buildLogSummary("24h", now).problems.length, 8);
});

test("30d has no previous period, because retention has pruned it", () => {
  seed([["2026-11-03T00:00:00.000Z", "warn", "system", "First day of the range"]]);

  const summary = buildLogSummary("30d", now);

  assert.equal(summary.buckets.length, 30);
  assert.equal(summary.buckets[0].start, "2026-11-03T00:00:00.000Z");
  assert.equal(summary.buckets[0].warn, 1);
  assert.equal(summary.previous, null);
});

test("an empty range still has every bucket, all zero", () => {
  seed([]);

  const summary = buildLogSummary("7d", now);

  assert.equal(summary.buckets.length, 7);
  assert.ok(summary.buckets.every((b) => b.total === 0));
  assert.deepEqual(summary.totals, { error: 0, warn: 0, info: 0, total: 0 });
  assert.deepEqual(summary.categories, []);
  assert.deepEqual(summary.problems, []);
});
