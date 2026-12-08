import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";

// config.ts reads CONFIG_DIR at import.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-yt-playlist-tasks-"));
process.env.CONFIG_DIR = path.join(root, "config");
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");

const config = await import("../config.js");
const db = await import("../db.js");
const { registerSettingsTasksRoutes } = await import("./settings-tasks.js");
const { defaultPlaylistFields, readPlaylists, removePlaylist, savePlaylist } = await import("../youtube/playlists.js");

const app = express();
app.use(express.json());
registerSettingsTasksRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const AI = "PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8";
const TALKS = "PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf";

function addTask(target: string, code: string): number {
  return config.createTask({
    source_lang: config.AUTO_SOURCE_LANGUAGE,
    target_lang: target,
    output_pattern: `{{name}}.${code}.srt`,
    lang_code: code,
  }).lastInsertRowid;
}

function follow(id: string, title: string, subtitleTaskIds: number[]): void {
  savePlaylist({ id, title, youtubeTitle: title, ...defaultPlaylistFields(title), subtitleTaskIds });
}

const taskIdsByTitle = () => Object.fromEntries(readPlaylists().map((p) => [p.title, p.subtitleTaskIds]));

beforeEach(() => {
  for (const playlist of readPlaylists()) removePlaylist(playlist.id);
});

test("deleting a translation task takes it off every playlist that listed it", async () => {
  const japanese = addTask("Japanese", "jpn");
  const korean = addTask("Korean", "kor");
  follow(AI, "AI", [japanese, korean]);
  follow(TALKS, "Talks", [korean]);

  const res = await fetch(`${base}/api/tasks/${japanese}`, { method: "DELETE" });

  assert.equal(res.status, 200);
  assert.deepEqual(taskIdsByTitle(), { AI: [korean], Talks: [korean] });
});

test("a follow keeps only the tasks that exist, in the order it lists them", () => {
  const french = addTask("French", "fre");
  const german = addTask("German", "ger");
  follow(AI, "AI", [german, french + 1000, french]);

  assert.deepEqual(taskIdsByTitle(), { AI: [german, french] });
});

test("a task cannot be deleted while it translates a file, and stays on its playlists", async () => {
  const dutch = addTask("Dutch", "dut");
  follow(AI, "AI", [dutch]);
  db.createJob({
    task_id: dutch,
    srt_path: "/media/a.srt",
    output_path: "/media/a.dut.srt",
    video_path: null,
    status: "translating",
  });

  const res = await fetch(`${base}/api/tasks/${dutch}`, { method: "DELETE" });

  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /Stop that job/);
  assert.deepEqual(taskIdsByTitle(), { AI: [dutch] });
  assert.ok(config.getTask(dutch));
});
