import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";

// db.ts and logger.ts open their folders at import, so point them at a scratch folder first.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-logs-routes-"));
process.env.CONFIG_DIR = path.join(scratch, "config");
process.env.DATA_DIR = path.join(scratch, "data");
const { default: db } = await import("../db.js");
const { registerLogsRoutes } = await import("./logs.js");

const app = express();
registerLogsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

const insert = db.prepare("INSERT INTO logs (timestamp, level, category, message) VALUES (?, ?, ?, ?)");
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

test("the summary defaults to the last 24 hours and refuses other ranges", async () => {
  db.prepare("DELETE FROM logs").run();
  insert.run(hoursAgo(1), "error", "translate", "Translation failed for /media/Serenity/a.srt: 429");

  const summary = await (await fetch(`${base}/api/logs/summary`)).json();
  assert.equal(summary.range, "24h");
  assert.equal(summary.totals.error, 1);

  for (const bad of ["1y", "", "24h&range=7d"]) {
    const res = await fetch(`${base}/api/logs/summary?range=${bad}`);
    assert.equal(res.status, 400, `range=${bad}`);
    assert.deepEqual(await res.json(), { error: "range must be one of 24h, 7d, 30d" });
  }
});

test("the list narrows to a time slice and to one problem's pattern", async () => {
  db.prepare("DELETE FROM logs").run();
  insert.run(hoursAgo(30), "error", "translate", "Translation failed for /media/Serenity/a.srt: 429");
  insert.run(hoursAgo(2), "error", "translate", "Translation failed for /media/Anchor/b.srt: 503");
  insert.run(hoursAgo(2), "error", "queue", "Queue run failed");
  insert.run(hoursAgo(1), "info", "scan", "Scan finished");

  const list = async (query: string) =>
    ((await (await fetch(`${base}/api/logs?${query}`)).json()) as Array<{ message: string }>).map((r) => r.message);

  const pattern = encodeURIComponent("Translation failed for <path>: #");
  assert.deepEqual(await list(`pattern=${pattern}`), [
    "Translation failed for /media/Anchor/b.srt: 503",
    "Translation failed for /media/Serenity/a.srt: 429",
  ]);
  const from = encodeURIComponent(hoursAgo(3));
  const to = encodeURIComponent(hoursAgo(1.5));
  assert.deepEqual(await list(`from=${from}&to=${to}`), [
    "Queue run failed",
    "Translation failed for /media/Anchor/b.srt: 503",
  ]);
  assert.equal((await fetch(`${base}/api/logs?from=yesterday`)).status, 400);
});
