import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

// A task the upgrade restored without knowing its language translates nothing until the user edits it.
// config.ts, db.ts and scanner.ts read these at import, so point them at a scratch folder first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-restored-tasks-"));
const mediaDir = path.join(root, "media");
process.env.MEDIA_DIR = mediaDir;
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
fs.mkdirSync(mediaDir);
const config = await import("./config.js");
const db = await import("./db.js");
const { scanFolder } = await import("./scanner.js");
const { queueFileTranslation } = await import("./file-translation.js");
const { queueFolderTranslation } = await import("./folder-translation.js");
const { default: express } = await import("express");
const { registerJobsRoutes } = await import("./routes/jobs.js");
const queue = await import("./queue.js");
const raw = db.default;

const app = express();
app.use(express.json());
registerJobsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  queue.requestStop();
  server.closeAllConnections();
  server.close();
});

function restoredTask(id: number, code: string): void {
  raw
    .prepare(
      "INSERT INTO tasks (id, source_lang, target_lang, output_pattern, lang_code, enabled, restored, created_at) VALUES (?, 'Automatic', ?, '{{name}}.{{lang_code}}.srt', ?, 0, 1, '2026-01-01T00:00:00.000Z')",
    )
    .run(id, `Restored task ${id} (${code})`, code);
}

function library(name: string, files: string[]): string {
  const dir = path.join(mediaDir, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(dir, file), "1\n00:00:01,000 --> 00:00:02,000\nhi\n");
  return dir;
}

function heldJob(taskId: number, srt: string): number {
  const { lastInsertRowid } = raw
    .prepare("INSERT INTO jobs (task_id, srt_path, output_path, status, error) VALUES (?, ?, ?, 'error', 'held')")
    .run(taskId, srt, srt.replace(/\.srt$/, `.t${taskId}.srt`));
  return Number(lastInsertRowid);
}

const jobsOf = (taskId: number) =>
  raw.prepare("SELECT id, status FROM jobs WHERE task_id = ? ORDER BY id").all(taskId) as Array<{
    id: number;
    status: string;
  }>;

test("a library scan never applies a restored task, even where a folder chose it", async () => {
  restoredTask(40, "t40");
  library("Shows", ["ep1.srt", "ep1.mkv"]);
  raw
    .prepare(
      "INSERT INTO folder_settings (path, automation, source_kind, no_subtitle, without_video) VALUES ('Shows', 'inherit', 'inherit', 'inherit', 'inherit')",
    )
    .run();
  raw.prepare("INSERT INTO folder_tasks (folder, task_id) VALUES ('Shows', 40)").run();
  raw.prepare("UPDATE tasks SET enabled = 1 WHERE id = 40").run();

  await scanFolder(true);

  assert.deepEqual(jobsOf(40), []);
});

test("a one-off translation never reuses a restored task, and says which task holds its code", () => {
  restoredTask(41, "ita");
  const dir = library("one-off", ["Film.srt"]);
  const srt = path.join(dir, "Film.srt");

  const byCode = queueFileTranslation(srt, { targetLang: "Italian", langCode: "ita" });
  const byId = queueFileTranslation(srt, { taskId: 41 });

  for (const result of [byCode, byId]) {
    assert.equal(result.kind, "rejected");
    assert.ok(result.kind === "rejected");
    assert.equal(result.status, 409);
    assert.match(result.error, /restored/i);
  }
  assert.deepEqual(jobsOf(41), []);
});

test("a folder translation into a restored task is refused", async () => {
  restoredTask(42, "t42");
  const dir = library("folder", ["a.srt"]);

  const result = await queueFolderTranslation({ dir, scope: "folder", embedded: false }, { taskId: 42 });

  assert.equal(result.kind, "rejected");
  assert.ok(result.kind === "rejected");
  assert.match(result.error, /restored/i);
  assert.deepEqual(jobsOf(42), []);
});

test("no path queues or retries a restored task's job", async () => {
  restoredTask(43, "t43");
  const dir = library("held", ["b.srt", "c.srt"]);
  const job = heldJob(43, path.join(dir, "b.srt"));

  const created = db.createJob({
    task_id: 43,
    srt_path: path.join(dir, "c.srt"),
    output_path: path.join(dir, "c.t43.srt"),
    video_path: null,
  });
  const res = await fetch(`${url}/api/jobs/${job}/retry`, { method: "POST" });
  const body = (await res.json()) as { error?: string };

  assert.equal(created.changes, 0);
  assert.equal(db.resetJob(job), 0);
  assert.deepEqual(db.resetJobs([job]), []);
  assert.equal(db.forceJob(job), 0);
  assert.equal(res.status, 409);
  assert.match(String(body.error), /restored/i);
  assert.deepEqual(jobsOf(43), [{ id: job, status: "error" }]);
});

test("retrying or forcing selected jobs says how many their restored task kept back", async () => {
  restoredTask(45, "t45");
  const dir = library("selected", ["e.srt", "f.srt"]);
  const held = heldJob(45, path.join(dir, "e.srt"));
  const done = heldJob(45, path.join(dir, "f.srt"));
  raw.prepare("UPDATE jobs SET status = 'done', error = NULL WHERE id = ?").run(done);
  const select = async (action: string) => {
    const res = await fetch(`${url}/api/jobs/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [held, done] }),
    });
    return res.json();
  };

  assert.deepEqual(await select("retry-selected"), { ok: true, updated: 0, restored: 1 });
  assert.deepEqual(await select("force-selected"), { ok: true, updated: 0, restored: 1 });
});

test("giving a restored task its language clears the mark, and its jobs can run again", () => {
  restoredTask(44, "t44");
  const dir = library("edited", ["d.srt"]);
  const job = heldJob(44, path.join(dir, "d.srt"));

  config.updateTask(44, { enabled: 1 });
  assert.equal(config.getTask(44)?.restored, 1, "enabling alone does not say what language it is");
  assert.equal(db.resetJob(job), 0);

  config.updateTask(44, { target_lang: "Swedish", lang_code: "swe" });

  assert.equal(config.getTask(44)?.restored, undefined);
  assert.equal(db.resetJob(job), 1);
});
