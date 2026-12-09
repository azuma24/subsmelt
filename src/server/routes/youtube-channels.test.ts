import { after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-yt-channels-"));
process.env.CONFIG_DIR = path.join(root, "config");
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");
process.env.SUBSMELT_YTDLP_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "../youtube/fake-yt-dlp.mjs");

const SERENITY_ID = "UCserenity0000000000000a";
const LATEST = "PLserenitylatest1";
const TALKS = "PLserenitytalks01";
const HARBOUR = "PLanchorharbour01";
const listing = (id: string, title: string, channel: string, channelId: string) =>
  JSON.stringify({ id, title, channel, channel_id: channelId, availability: "public", playlist_count: 0, entries: [] });
process.env.FAKE_YTDLP_STDOUT = listing(LATEST, "Latest", "Serenity", SERENITY_ID);

const db = (await import("../db.js")).default;
const { registerSettingsTasksRoutes } = await import("./settings-tasks.js");
const { registerYoutubeRoutes } = await import("./youtube.js");
const { YoutubeStore } = await import("../youtube/store.js");
const { YoutubeWorker } = await import("../youtube/worker.js");
const { findPlaylist } = await import("../youtube/playlists.js");
const { buildMove } = await import("../youtube/folder-move/plan.js");
const intent = await import("../youtube/folder-move/intent.js");

const NOTES = path.join(root, "notes");
fs.mkdirSync(NOTES, { recursive: true });
const app = express();
app.use(express.json());
registerSettingsTasksRoutes(app);
const store = new YoutubeStore(db, { notesRoot: NOTES });
const worker = new YoutubeWorker(store);
worker.stop();
registerYoutubeRoutes(app, store, worker);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function call(method: string, url: string, body?: unknown) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function follow(id: string, title: string, channel: string, channelId: string, extra: object = {}) {
  process.env.FAKE_YTDLP_STDOUT = listing(id, title, channel, channelId);
  const preview = (await call("POST", "/api/youtube/playlists/preview", { url: id })).body;
  const followed = await call("POST", "/api/youtube/playlists", {
    url: id,
    title: preview.title,
    channel: preview.channel,
    channelId: preview.channelId,
    folder: preview.folder,
    secondBrainExport: preview.shared,
    backfill: { kind: "none" },
    ...extra,
  });
  assert.equal(followed.status, 201, JSON.stringify(followed.body));
  return { preview, followed: followed.body };
}

const channels = async () => (await call("GET", "/api/youtube/channels")).body.channels;
async function runEnded() {
  for (let tries = 0; tries < 200; tries++) {
    const report = (await call("GET", "/api/youtube/placement")).body;
    if (!report.running) return report;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the run did not end");
}

function seedFile(folder: string, videoId: string): string {
  const dir = path.join(root, "media", "YouTube", ...folder.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `Talk [${videoId}].m4a`);
  fs.writeFileSync(file, videoId);
  return file;
}

test("a new follow lands in Channel/Playlist, is grouped under its channel and is never moved on its own", async () => {
  const { preview, followed } = await follow(LATEST, "Latest", "Serenity", SERENITY_ID);
  assert.deepEqual([preview.folder, preview.shared, preview.name], ["Serenity/Latest", false, "Serenity"]);
  assert.equal(followed.folder, "Serenity/Latest");
  assert.deepEqual(await channels(), [
    { key: SERENITY_ID, name: "Serenity", folder: "Serenity", playlistIds: [LATEST], sharing: "none" },
  ]);
  assert.deepEqual((await call("GET", "/api/youtube/placement")).body.pending, []);

  const custom = await follow(HARBOUR, "Harbour days", "Anchor", "UCanchor00000000000000001", { folder: "Misc/Boats" });
  assert.equal(custom.followed.folder, "Misc/Boats");
  assert.deepEqual((await call("GET", "/api/youtube/placement")).body.pending, []);
  assert.equal((await call("POST", "/api/youtube/placement/move")).status, 202);
  assert.deepEqual((await runEnded()).entries, []);
  assert.equal(findPlaylist(HARBOUR)?.folder, "Misc/Boats");
});

test("sharing set for a channel covers its playlists and the ones followed later, and each can still differ", async () => {
  const on = await call("PUT", `/api/youtube/channels/${SERENITY_ID}/sharing`, { shared: true });
  assert.deepEqual(
    on.body.channels.map((channel: { name: string; sharing: string }) => [channel.name, channel.sharing]),
    [
      ["Anchor", "none"],
      ["Serenity", "all"],
    ],
  );
  assert.equal(findPlaylist(LATEST)?.secondBrainExport, true);
  assert.equal(findPlaylist(HARBOUR)?.secondBrainExport, false);

  const later = await follow(TALKS, "Talks", "Serenity", SERENITY_ID);
  assert.deepEqual([later.preview.folder, later.preview.shared], ["Serenity/Talks", true]);
  assert.equal(later.followed.secondBrainExport, true);
  assert.deepEqual((await call("GET", "/api/youtube/second-brain")).body, {
    folders: ["Serenity/Latest", "Serenity/Talks"],
    withheld: [],
  });

  await call("PUT", `/api/youtube/playlists/${TALKS}`, { secondBrainExport: false });
  assert.equal((await channels()).find((channel: { key: string }) => channel.key === SERENITY_ID).sharing, "mixed");
  assert.deepEqual((await call("GET", "/api/youtube/second-brain")).body.folders, ["Serenity/Latest"]);
  const selection = (await call("GET", "/api/youtube/notes/sync-state")).body.selection;
  assert.deepEqual(selection, [{ playlistId: LATEST, title: "Latest", folder: "Serenity/Latest" }]);

  const off = await call("PUT", `/api/youtube/channels/${SERENITY_ID}/sharing`, { shared: false });
  assert.equal(off.body.channels.find((channel: { key: string }) => channel.key === SERENITY_ID).sharing, "none");
  assert.equal((await call("PUT", `/api/youtube/channels/${SERENITY_ID}/sharing`, { shared: "yes" })).status, 400);
  assert.equal((await call("PUT", "/api/youtube/channels/UCnobody/sharing", { shared: true })).status, 404);
});

test("renaming a channel's folder moves each of its playlists there with its files", async () => {
  const latest = seedFile("Serenity/Latest", "serenity001");
  const talks = seedFile("Serenity/Talks", "serenity002");
  const boats = seedFile("Misc/Boats", "anchor00001");

  for (const [folder, code] of [
    ["a/b", "invalid_name"],
    ["Serenity", "same_folder"],
    ["serenity", "respelled"],
    ["Anchor", "folder_in_use"],
  ]) {
    const refused = await call("PUT", `/api/youtube/channels/${SERENITY_ID}/folder`, { folder });
    assert.equal(refused.body.code, code, folder);
  }
  const renamed = await call("PUT", `/api/youtube/channels/${SERENITY_ID}/folder`, { folder: "Calm Seas" });
  assert.equal(renamed.status, 202, JSON.stringify(renamed.body));
  assert.equal(renamed.body.channel.folder, "Calm Seas");
  const report = await runEnded();

  assert.deepEqual([report.entries, report.pending], [[], []]);
  assert.deepEqual(report.moved.slice(-2), ["Latest", "Talks"]);
  assert.equal(findPlaylist(LATEST)?.folder, "Calm Seas/Latest");
  assert.equal(findPlaylist(TALKS)?.folder, "Calm Seas/Talks");
  const moved = (file: string) => file.replace(`${path.sep}Serenity${path.sep}`, `${path.sep}Calm Seas${path.sep}`);
  assert.ok(fs.existsSync(moved(latest)) && fs.existsSync(moved(talks)));
  assert.ok(!fs.existsSync(latest) && fs.existsSync(boats));
  // A playlist of the channel followed after the rename goes to the folder the owner chose.
  process.env.FAKE_YTDLP_STDOUT = listing("PLserenitymore001", "More", "Serenity", SERENITY_ID);
  const preview = (await call("POST", "/api/youtube/playlists/preview", { url: "PLserenitymore001" })).body;
  assert.equal(preview.folder, "Calm Seas/More");
});

test("the download folder setting cannot change while a move of a playlist is unfinished", async () => {
  const { move } = await buildMove(
    { store, worker: { activeVideos: () => new Set<string>() } },
    findPlaylist(LATEST)!,
    "Latest renamed",
  );
  intent.writeIntent(move!);
  try {
    const refused = await call("POST", "/api/settings", { youtube_download_dir: "Elsewhere" });
    assert.equal(refused.status, 400);
    assert.match(refused.body.invalid.youtube_download_dir, /cannot change while a folder move/);
    assert.equal((await call("GET", "/api/settings")).body.youtube_download_dir, "YouTube");
    const same = await call("POST", "/api/settings", { youtube_download_dir: "YouTube" });
    assert.equal(same.status, 200);
    const rename = await call("PUT", `/api/youtube/channels/${SERENITY_ID}/folder`, { folder: "Other" });
    assert.deepEqual([rename.status, rename.body.code], [409, "move_pending"]);
  } finally {
    db.prepare("DELETE FROM youtube_folder_moves").run();
  }
  assert.equal((await call("POST", "/api/settings", { youtube_download_dir: "Elsewhere" })).status, 200);
  await call("POST", "/api/settings", { youtube_download_dir: "YouTube" });
});

test("a check names the channel of an old follow and moves nothing; the move asked for that playlist then moves it", async () => {
  db.prepare("DELETE FROM youtube_playlist_channels WHERE playlist_id = ?").run(HARBOUR);
  const boats = seedFile("Misc/Boats", "anchor00002");
  const before = (await call("GET", "/api/youtube/placement")).body;
  assert.deepEqual(before.pending, [{ playlistId: HARBOUR, to: null }]);
  process.env.FAKE_YTDLP_STDOUT = listing(HARBOUR, "Harbour days", "Anchor", "UCanchor00000000000000001");

  assert.equal((await call("POST", `/api/youtube/playlists/${HARBOUR}/sync`)).status, 200);
  const checked = await runEnded();
  assert.deepEqual(checked.pending, [{ playlistId: HARBOUR, to: "Anchor/Boats" }]);
  assert.ok(fs.existsSync(boats));
  assert.equal(findPlaylist(HARBOUR)?.folder, "Misc/Boats");

  assert.equal((await call("POST", "/api/youtube/placement/move", { playlistIds: "all" })).status, 400);
  const asked = await call("POST", "/api/youtube/placement/move", { playlistIds: [HARBOUR] });
  assert.equal(asked.status, 202);
  const report = await runEnded();

  assert.deepEqual([report.pending, report.entries, report.refusal], [[], [], null]);
  assert.equal(findPlaylist(HARBOUR)?.folder, "Anchor/Boats");
  assert.ok(!fs.existsSync(boats));
  assert.ok(fs.existsSync(path.join(root, "media", "YouTube", "Anchor", "Boats", path.basename(boats))));
});
