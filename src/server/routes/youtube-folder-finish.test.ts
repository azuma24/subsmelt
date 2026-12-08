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
const db = (await import("../db.js")).default;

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

async function call(method: string, url: string, body?: unknown) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const SERENITY = "PLserenityLatest0000000001";
const youtube = path.join(root, "media", "YouTube");
const TALK = "Tide talk [serenity001].m4a";
const old = path.join(youtube, "Latest", TALK);
const moved = path.join(youtube, "Serenity", TALK);
const summary = async () =>
  (await call("GET", "/api/youtube/playlists")).body.playlists.find((p: { id: string }) => p.id === SERENITY);
const route = (rest: string) => `/api/youtube/playlists/${SERENITY}/folder/${rest}`;

/** A move of Latest to Serenity that stopped with its one file at the given path. */
function stoppedMove(file: string) {
  db.prepare("DELETE FROM youtube_folder_moves").run();
  fs.rmSync(youtube, { recursive: true, force: true });
  savePlaylist({ id: SERENITY, title: "Latest", youtubeTitle: "Latest", ...defaultPlaylistFields("Latest") });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "media");
  const { size, mtimeMs } = fs.statSync(file);
  writeIntent({
    playlistId: SERENITY,
    mode: "whole",
    folder: { from: "Latest", to: "Serenity" },
    media: { from: "YouTube/Latest", to: "YouTube/Serenity" },
    notes: null,
    split: { media: false, notes: false },
    videoIds: [],
    entries: [
      {
        tree: "media",
        from: `YouTube/Latest/${TALK}`,
        to: `YouTube/Serenity/${TALK}`,
        size,
        mtimeMs: Math.round(mtimeMs),
      },
    ],
  });
}

test("a stopped move is shown on its playlist, keeps its folders, and finishes from there once the disk proves it", async () => {
  stoppedMove(moved);
  // The rename was done when the process died, and a copy of the file was put back at the old path since.
  fs.mkdirSync(path.dirname(old));
  fs.copyFileSync(moved, old);
  fs.utimesSync(old, fs.statSync(moved).atime, fs.statSync(moved).mtime);

  assert.deepEqual((await summary()).folderMove, { from: "Latest", to: "Serenity", running: null, error: null });
  assert.deepEqual(
    [(await call("DELETE", `/api/youtube/playlists/${SERENITY}`)).status, (await summary())?.id],
    [409, SERENITY],
  );
  const taken = await call("POST", "/api/youtube/playlists", {
    url: "PLanchorLatest000000000001",
    title: "Latest",
    folder: "Serenity",
  });
  assert.deepEqual([taken.status, taken.body.code, taken.body.playlist.id], [409, "folder_reserved", SERENITY]);
  assert.match(taken.body.error, /A folder move of Latest that did not finish uses that folder/);

  const report = await call("GET", route("move"));
  assert.deepEqual([report.status, report.body.canFinish, report.body.files.both], [200, false, 1]);
  assert.deepEqual(report.body.unproven, [{ tree: "media", from: "YouTube/Latest", to: "YouTube/Serenity", files: 1 }]);

  const blocked = await call("POST", route("finish"));
  assert.deepEqual([blocked.status, blocked.body.code, blocked.body.failure.state], [409, "move_failed", "pending"]);
  assert.equal((await summary()).folderMove.error, `YouTube/Latest/${TALK}: is in both folders`);
  assert.ok(fs.existsSync(old) && fs.existsSync(moved), "nothing was moved or deleted");

  fs.rmSync(old);
  const finished = await call("POST", route("finish"));
  assert.equal(finished.status, 200);
  assert.equal(finished.body.playlist.folder, "Serenity");
  assert.equal(finished.body.playlist.folderMove, null);
  assert.equal((await call("POST", route("finish"))).status, 404);
  assert.equal((await call("GET", route("move"))).status, 404);
});

test("Forget this move answers with the folder to restore, then drops the record once the files are back", async () => {
  stoppedMove(old);
  assert.deepEqual([(await call("DELETE", route("move"))).body.code], ["move_finishable"]);

  // The file is gone from both folders: the move can neither finish nor be forgotten.
  fs.renameSync(old, path.join(root, "elsewhere.m4a"));
  const refused = await call("DELETE", route("move"));
  assert.deepEqual([refused.status, refused.body.code], [409, "move_unresolved"]);
  assert.deepEqual(refused.body.report.forget, {
    resolved: 0,
    unresolved: [{ tree: "media", folder: "YouTube/Latest", files: 1 }],
  });
  assert.match(refused.body.error, /1 in YouTube\/Latest \(the media folder\)\. Put them back there/);

  // Put back by a copy, it is not the file the move listed: Finish move refuses it, Forget this move does not.
  fs.writeFileSync(old, "a restored copy");
  assert.equal((await call("POST", route("finish"))).body.failure.cause, "is not the file the move listed");
  const forgotten = await call("DELETE", route("move"));
  assert.deepEqual(
    [forgotten.status, forgotten.body.playlist.folder, forgotten.body.playlist.folderMove],
    [200, "Latest", null],
  );
  assert.equal(fs.readFileSync(old, "utf8"), "a restored copy");
  assert.equal((await call("DELETE", route("move"))).status, 404);
});
