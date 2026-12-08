import { after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";

// config.ts and db.ts load from these folders at import, so set them first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-list-keys-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = path.join(root, "media");
fs.mkdirSync(process.env.MEDIA_DIR, { recursive: true });
const config = await import("./config.js");
const db = await import("./db.js");
const { listFolderSettings, saveFolderSettings } = await import("./folder-settings.js");
const { createBatch } = await import("./translation-batches.js");
const { defaultPlaylistFields, findPlaylist, readPlaylists, removePlaylist, savePlaylist } = await import(
  "./youtube/playlists.js"
);
const { YoutubeStore } = await import("./youtube/store.js");
const { registerSettingsTasksRoutes } = await import("./routes/settings-tasks.js");

const app = express();
app.use(express.json());
registerSettingsTasksRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const sql = db.default;

function addTask(target: string, code: string): number {
  return config.createTask({
    source_lang: config.AUTO_SOURCE_LANGUAGE,
    target_lang: target,
    output_pattern: `{{name}}.${code}.srt`,
    lang_code: code,
  }).lastInsertRowid;
}

function addJob(taskId: number, name: string, status: string): string {
  const output = path.join(process.env.MEDIA_DIR as string, `${name}.out.srt`);
  db.createJob({
    task_id: taskId,
    srt_path: path.join(process.env.MEDIA_DIR as string, `${name}.srt`),
    output_path: output,
    video_path: null,
    status,
  });
  return output;
}

const folder = (folderPath: string, extraTaskIds: number[]) =>
  saveFolderSettings(
    {
      path: folderPath,
      automation: "inherit",
      source: { kind: "inherit" },
      noSubtitle: "inherit",
      extraTaskIds,
      withoutVideo: "inherit",
    },
    process.env.MEDIA_DIR as string,
  );

test("deleting a task removes its jobs, batches, partial files and every choice that names it", async () => {
  const spanish = addTask("Spanish", "spa");
  const italian = addTask("Italian", "ita");
  const pendingOutput = addJob(spanish, "pending", "pending");
  addJob(spanish, "done", "done");
  addJob(spanish, "failed", "error");
  addJob(italian, "other", "pending");
  fs.writeFileSync(`${pendingOutput}.part`, "half");
  const batch = createBatch({ folder: "Shows", scope: "folder", taskId: spanish });
  await folder("Shows", [spanish]);
  await folder("Movies", [spanish, italian]);
  savePlaylist({
    id: "PLspanish0001",
    title: "Lessons",
    youtubeTitle: "Lessons",
    ...defaultPlaylistFields("Lessons"),
    subtitleTaskIds: [spanish, italian],
  });

  const res = await fetch(`${base}/api/tasks/${spanish}`, { method: "DELETE" });

  assert.equal(res.status, 200);
  assert.equal(config.getTask(spanish), undefined);
  assert.deepEqual(
    db.getJobs().map((job) => `${job.task_id}:${job.status}`),
    [`${italian}:pending`],
  );
  assert.equal(sql.prepare("SELECT 1 FROM translation_batches WHERE id = ?").get(batch), undefined);
  assert.equal(fs.existsSync(`${pendingOutput}.part`), false);
  assert.deepEqual(
    listFolderSettings().map((entry) => [entry.path, entry.extraTaskIds]),
    [["Movies", [italian]]],
  );
  assert.deepEqual(findPlaylist("PLspanish0001")?.subtitleTaskIds, [italian]);
});

test("no row can name a task that does not exist", () => {
  assert.throws(() => createBatch({ folder: "Ghost", scope: "folder", taskId: 9999 }), /FOREIGN KEY constraint failed/);
});

test("a job for a task deleted meanwhile, as a YouTube download finishing late asks for, is skipped", async () => {
  const task = addTask("Basque", "baq");
  await fetch(`${base}/api/tasks/${task}`, { method: "DELETE" });

  const created = db.createJob({
    task_id: task,
    srt_path: path.join(process.env.MEDIA_DIR as string, "late.srt"),
    output_path: path.join(process.env.MEDIA_DIR as string, "late.baq.srt"),
    video_path: null,
  });

  assert.equal(created.changes, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) FROM jobs WHERE task_id = ?").pluck().get(task), 0);
  assert.ok(
    db.getLogs({ limit: 5 }).some((entry) => entry.message.includes(`task #${task} was deleted`)),
    "the skip is logged",
  );
});

test("a deleted task's id is never handed out again", async () => {
  const first = addTask("Polish", "pol");
  await fetch(`${base}/api/tasks/${first}`, { method: "DELETE" });
  assert.ok(addTask("Czech", "cze") > first);
});

test("unfollowing keeps the playlist row its videos point at, which cannot be deleted or named wrong", () => {
  const store = new YoutubeStore(sql);
  savePlaylist({ id: "PLkept000001", title: "Kept", youtubeTitle: "Kept", ...defaultPlaylistFields("Kept") });
  store.applyListing(
    "PLkept000001",
    [
      {
        videoId: "dQw4w9WgXcQ",
        title: "One",
        channel: null,
        durationS: 60,
        publishedAt: null,
        position: 1,
        initial: { status: "new" },
      },
    ],
    { complete: true, now: new Date().toISOString() },
  );

  assert.equal(removePlaylist("PLkept000001"), true);

  assert.equal(findPlaylist("PLkept000001"), undefined);
  assert.equal(
    readPlaylists().some((p) => p.id === "PLkept000001"),
    false,
  );
  assert.equal(store.getVideo("dQw4w9WgXcQ")?.playlist_id, "PLkept000001");
  assert.throws(
    () => sql.prepare("DELETE FROM youtube_playlists WHERE id = ?").run("PLkept000001"),
    /FOREIGN KEY constraint failed/,
  );
  assert.throws(() => sql.prepare("UPDATE youtube_videos SET playlist_id = 'PLnever00001'").run(), /FOREIGN KEY/);
});

test("following again puts the playlist after the others with its new choices", () => {
  savePlaylist({ id: "PLfirst00001", title: "First", youtubeTitle: "First", ...defaultPlaylistFields("First") });
  const slovak = addTask("Slovak", "slo");
  savePlaylist({
    id: "PLkept000001",
    title: "Kept again",
    youtubeTitle: "Kept again",
    ...defaultPlaylistFields("Kept"),
    subtitleTaskIds: [slovak],
  });

  const ids = readPlaylists().map((p) => p.id);
  assert.ok(ids.indexOf("PLkept000001") > ids.indexOf("PLfirst00001"));
  assert.deepEqual(findPlaylist("PLkept000001")?.subtitleTaskIds, [slovak]);
  assert.equal(findPlaylist("PLkept000001")?.title, "Kept again");
});
