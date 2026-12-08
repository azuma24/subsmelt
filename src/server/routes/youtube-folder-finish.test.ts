import { after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express from "express";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-yt-finish-"));
process.env.CONFIG_DIR = path.join(root, "config");
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { defaultPlaylistFields, savePlaylist } = await import("../youtube/playlists.js");
const { registerYoutubeRoutes } = await import("./youtube.js");
const { YoutubeStore } = await import("../youtube/store.js");
const { YoutubeWorker } = await import("../youtube/worker.js");
const { writeIntent } = await import("../youtube/folder-move/intent.js");

const app = express();
app.use(express.json());
const store = new YoutubeStore(new Database(":memory:"), { notesRoot: path.join(root, "notes") });
const worker = new YoutubeWorker(store);
worker.stop();
registerYoutubeRoutes(app, store, worker);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function call(method: string, url: string) {
  const res = await fetch(`${base}${url}`, { method, headers: { "content-type": "application/json" } });
  return { status: res.status, body: await res.json() };
}

const SERENITY = "PLserenityLatest0000000001";
const youtube = path.join(root, "media", "YouTube");
const stray = path.join(youtube, "Latest", "stray.txt");
const summary = async () =>
  (await call("GET", "/api/youtube/playlists")).body.playlists.find((p: { id: string }) => p.id === SERENITY);

test("a stopped move is shown on its playlist and finishes from there once nothing is in its way", async () => {
  savePlaylist({ id: SERENITY, title: "Latest", youtubeTitle: "Latest", ...defaultPlaylistFields("Latest") });
  fs.mkdirSync(path.join(youtube, "Serenity"), { recursive: true });
  fs.writeFileSync(path.join(youtube, "Serenity", "Tide talk [serenity001].m4a"), "media");
  // The rename was done when the process died, and something made the old folder again with a file in it.
  fs.mkdirSync(path.dirname(stray));
  fs.writeFileSync(stray, "someone else's");
  writeIntent({
    playlistId: SERENITY,
    mode: "whole",
    folder: { from: "Latest", to: "Serenity" },
    media: { from: "YouTube/Latest", to: "YouTube/Serenity" },
    notes: null,
    split: { media: false, notes: false },
    videoIds: [],
    steps: [{ tree: "media", kind: "dir", from: "YouTube/Latest", to: "YouTube/Serenity" }],
  });

  assert.deepEqual((await summary()).folderMove, {
    readable: true,
    media: { from: "Latest", to: "Serenity", files: "both" },
    notes: null,
    error: null,
  });
  assert.deepEqual(
    [(await call("DELETE", `/api/youtube/playlists/${SERENITY}`)).status, (await summary())?.id],
    [409, SERENITY],
  );

  const blocked = await call("POST", `/api/youtube/playlists/${SERENITY}/folder/finish`);
  assert.deepEqual([blocked.status, blocked.body.code, blocked.body.failure.state], [409, "move_failed", "pending"]);
  assert.equal((await summary()).folderMove.error, "YouTube/Latest: holds files, and so does YouTube/Serenity");

  fs.rmSync(stray);
  const finished = await call("POST", `/api/youtube/playlists/${SERENITY}/folder/finish`);
  assert.equal(finished.status, 200);
  assert.equal(finished.body.playlist.folder, "Serenity");
  assert.equal(finished.body.playlist.folderMove, null);
  assert.equal((await call("POST", `/api/youtube/playlists/${SERENITY}/folder/finish`)).status, 404);
});
