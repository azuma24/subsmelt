import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-output-claims-"));
const mediaDir = path.join(root, "media");
fs.mkdirSync(mediaDir);
process.env.MEDIA_DIR = mediaDir;
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
const config = await import("./config.js");
const db = await import("./db.js");
const { scanFolder } = await import("./scanner.js");
const { saveFolderSettings } = await import("./folder-settings.js");
const { emptyFolderSettings } = await import("../shared/folder-settings.js");
const { queueFileTranslation } = await import("./file-translation.js");

for (const task of [...config.getTasks()]) config.deleteTask(task.id);
const chinese = Number(
  config.createTask({
    source_lang: config.AUTO_SOURCE_LANGUAGE,
    target_lang: "Traditional Chinese",
    output_pattern: "{{name}}.chi.srt",
    lang_code: "chi",
  }).lastInsertRowid,
);

async function manualFolder(name: string, files: string[]): Promise<string> {
  const dir = path.join(mediaDir, name);
  fs.mkdirSync(dir);
  for (const file of files) fs.writeFileSync(path.join(dir, file), "");
  await saveFolderSettings({ ...emptyFolderSettings(name), automation: "manual" }, mediaDir);
  return dir;
}

/** A job that ran: it claimed its output, then ended as `status`. */
function ranJob(dir: string, source: string, output: string, status: string): number {
  const id = Number(
    db.createJob({
      task_id: chinese,
      srt_path: path.join(dir, source),
      output_path: path.join(dir, output),
      video_path: null,
    }).lastInsertRowid,
  );
  db.updateJob(id, { status: "translating" });
  assert.equal(db.claimJobOutput(id, path.join(dir, output)), true);
  db.updateJob(id, { status });
  // A scan judges only jobs unchanged since before its own second; these ended long ago.
  db.default.prepare("UPDATE jobs SET updated_at = datetime('now', '-1 hour') WHERE id = ?").run(id);
  return id;
}

const translate = (dir: string, source: string) => queueFileTranslation(path.join(dir, source), { taskId: chinese });

test("Translate on the new transcript works right after Refresh, before any scan", async () => {
  const dir = await manualFolder("Anchor", ["Talk.mp4", "Talk.jpn.srt"]);
  const dead = ranJob(dir, "Talk.kor.srt", "Talk.chi.srt", "done");

  const preview = await scanFolder(false);
  const shown = preview.files.flatMap((file) => file.subtitles).find((sub) => sub.srtName === "Talk.jpn.srt");
  assert.deepEqual(
    shown?.tasks.map((task) => task.status),
    ["new"],
  );

  const answer = translate(dir, "Talk.jpn.srt");

  assert.equal(answer.kind, "queued");
  assert.ok(answer.kind === "queued");
  assert.equal(db.getJob(answer.jobId)?.output_path, path.join(dir, "Talk.chi.srt"));
  assert.equal(db.getJob(dead), undefined);
});

test("a failed job whose subtitle was deleted gives up its output too", async () => {
  const dir = await manualFolder("Failed", ["Talk.mp4", "Talk.jpn.srt"]);
  ranJob(dir, "Talk.kor.srt", "Talk.chi.srt", "error");

  assert.equal(translate(dir, "Talk.jpn.srt").kind, "queued");
});

test("an owner whose subtitle is still on disk keeps its output", async () => {
  const dir = await manualFolder("Serenity", ["Talk.mp4", "Talk.kor.srt", "Talk.jpn.srt"]);
  const owner = ranJob(dir, "Talk.kor.srt", "Talk.chi.srt", "done");

  const answer = translate(dir, "Talk.jpn.srt");

  assert.deepEqual(answer, { kind: "rejected", status: 409, error: "Another job already owns Talk.chi.srt" });
  assert.equal(db.getJobOutputOwner(path.join(dir, "Talk.chi.srt"))?.id, owner);
});

test("a failed folder translation, which reads its subtitle from the video on retry, keeps its output", async () => {
  const dir = await manualFolder("Track", ["Talk.mp4", "Talk.jpn.srt"]);
  const owner = ranJob(dir, "Talk.kor.srt", "Talk.chi.srt", "error");
  db.default.prepare("UPDATE jobs SET source_track = 2 WHERE id = ?").run(owner);

  assert.equal(translate(dir, "Talk.jpn.srt").kind, "rejected");
  assert.equal(db.getJobOutputOwner(path.join(dir, "Talk.chi.srt"))?.id, owner);
});

test("a folder that cannot be read releases nothing", async (t) => {
  const dir = await manualFolder("Unreadable", ["Talk.mp4", "Talk.jpn.srt"]);
  const owner = ranJob(dir, "Talk.kor.srt", "Talk.chi.srt", "done");
  const readdirSync = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
    if (args[0] === dir) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    return readdirSync(...args);
  });

  assert.equal(translate(dir, "Talk.jpn.srt").kind, "rejected");
  assert.equal(db.getJobOutputOwner(path.join(dir, "Talk.chi.srt"))?.id, owner);
});

test("a dead job's translation still on disk stays the translation", async () => {
  const dir = await manualFolder("Kept", ["Talk.mp4", "Talk.jpn.srt", "Talk.chi.srt"]);
  const owner = ranJob(dir, "Talk.kor.srt", "Talk.chi.srt", "done");

  assert.deepEqual(translate(dir, "Talk.jpn.srt"), {
    kind: "rejected",
    status: 409,
    error: "Talk.chi.srt already exists",
  });
  assert.equal(db.getJobOutputOwner(path.join(dir, "Talk.chi.srt"))?.id, owner);
});

test("an empty folder, which is what an unmounted share looks like, releases nothing", async () => {
  const { removeDeadJobsFor } = await import("./dead-jobs.js");
  const dir = await manualFolder("Unmounted", ["Talk.mp4", "Talk.kor.srt"]);
  const owner = ranJob(dir, "Talk.kor.srt", "Talk.chi.srt", "error");
  for (const file of fs.readdirSync(dir)) fs.rmSync(path.join(dir, file));

  removeDeadJobsFor(path.join(dir, "Talk.chi.srt"));

  assert.equal(db.getJob(owner)?.id, owner);
});
