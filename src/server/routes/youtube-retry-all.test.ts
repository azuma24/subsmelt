import { after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express from "express";

// config.ts reads CONFIG_DIR at import.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-yt-retry-all-"));
process.env.CONFIG_DIR = path.join(root, "config");
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");

const { registerYoutubeRoutes } = await import("./youtube.js");
const { YoutubeStore } = await import("../youtube/store.js");
const { YoutubeWorker } = await import("../youtube/worker.js");
const { defaultPlaylistFields, savePlaylist } = await import("../youtube/playlists.js");
const { takeFolderMoveLock } = await import("../folder-move-lock.js");

const PL = "PLserenityTalks00000000001";
const T0 = "2026-12-01T10:00:00.000Z";
const MEDIA = "YouTube/Serenity/Talks/Harbour talk [aaaaaaaaaa2].m4a";

const app = express();
app.use(express.json());
const store = new YoutubeStore(new Database(":memory:"));
// Stopped, so nothing downloads behind the assertions.
const worker = new YoutubeWorker(store);
worker.stop();
registerYoutubeRoutes(app, store, worker);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

savePlaylist({ id: PL, title: "Talks", youtubeTitle: "Talks", ...defaultPlaylistFields("Serenity/Talks") });
const ids = ["aaaaaaaaaa1", "aaaaaaaaaa2", "aaaaaaaaaa3", "aaaaaaaaaa4"];
store.applyListing(
  PL,
  ids.map((videoId, i) => ({
    videoId,
    title: `Harbour talk ${i + 1}`,
    channel: "Serenity",
    durationS: 600,
    publishedAt: "2026-11-30",
    position: i + 1,
    initial: { status: "queued" as const },
  })),
  { complete: true, now: T0 },
);
for (const videoId of ids) store.setStatus(videoId, "downloading", { now: T0 });
// Three that failed before causes were recorded, as an older version left them, and one that failed since.
store.setStatus("aaaaaaaaaa1", "failed", { now: T0, reason: "ERROR: Postprocessing: Conversion failed!", attempts: 4 });
store.setStatus("aaaaaaaaaa2", "transcribing", { now: T0, mediaPath: MEDIA });
store.setStatus("aaaaaaaaaa2", "failed", { now: T0, reason: "fetch failed", attempts: 4 });
store.setStatus("aaaaaaaaaa3", "transcribing", { now: T0, mediaPath: MEDIA });
store.setStatus("aaaaaaaaaa3", "transcribing", {
  now: T0,
  reason: "Transcription backend returned HTTP 500",
  failure: "transcription_failed",
  attempts: 1,
  retryAfter: "2026-12-01T10:10:00.000Z",
});
store.setStatus("aaaaaaaaaa4", "failed", {
  now: T0,
  reason: "ERROR: [youtube] aaaaaaaaaa4: Requested format is not available",
  failure: "download_format",
});

async function call(method: string, url: string) {
  const res = await fetch(`${base}${url}`, { method });
  return { status: res.status, body: await res.json() };
}

test("each video says why it failed, from its recorded cause or its old reason, and the raw column stays private", async () => {
  const { body } = await call("GET", `/api/youtube/playlists/${PL}/videos`);
  const failures = Object.fromEntries(
    body.videos.map((video: { video_id: string; failure: string | null }) => [video.video_id, video.failure]),
  );
  assert.deepEqual(failures, {
    aaaaaaaaaa1: "download_failed",
    aaaaaaaaaa2: "backend_unreachable",
    aaaaaaaaaa3: "transcription_failed",
    aaaaaaaaaa4: "download_format",
  });
  assert.equal("failure_cause" in body.videos[0], false);
});

test("Retry all is refused while a folder move holds the playlist, and changes nothing", async (t) => {
  const lock = takeFolderMoveLock(PL, { playlistId: PL, title: "Talks", covers: () => false });
  t.after(() => lock?.release());

  const { status, body } = await call("POST", `/api/youtube/playlists/${PL}/videos/retry`);

  assert.equal(status, 409);
  assert.equal(body.code, "folder_move_pending");
  assert.match(body.error, /Talks is being moved/);
  assert.equal(store.getVideo("aaaaaaaaaa1")!.status, "failed");
});

test("Retry all queues every failed video in one request and says how many", async () => {
  const { status, body } = await call("POST", `/api/youtube/playlists/${PL}/videos/retry`);

  assert.equal(status, 200);
  assert.deepEqual(body, { queued: 3, removed: 0, otherPlaylist: 0 });
  assert.deepEqual(
    ids.map((videoId) => store.getVideo(videoId)!.status),
    ["queued", "queued", "transcribing", "queued"],
  );
  assert.equal((await call("POST", "/api/youtube/playlists/PLnotFollowed000000000001/videos/retry")).status, 404);
});
