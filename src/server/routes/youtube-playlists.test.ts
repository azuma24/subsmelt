import { after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import express from "express";

// config.ts reads CONFIG_DIR at import; the sync shells out to the fake yt-dlp.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-yt-routes-"));
process.env.CONFIG_DIR = path.join(root, "config");
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");
process.env.SUBSMELT_YTDLP_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "../youtube/fake-yt-dlp.mjs");

const PL = "PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8";
const ts = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;
process.env.FAKE_YTDLP_STDOUT = JSON.stringify({
  id: PL,
  title: "AI",
  availability: "unlisted",
  channel: "Ada",
  playlist_count: 3,
  entries: [
    { id: "uXspbC2srEQ", title: "Introducing dots", channel: "OpenAI", duration: 148, timestamp: ts("2026-09-30") },
    { id: "LKsEieYbUz4", title: "[Private video]", duration: null },
    {
      id: "qN6OM1IzjIE",
      title: "Teaching in the Age of AI",
      channel: "Jane Street",
      duration: 5798,
      timestamp: ts("2025-06-30"),
    },
  ],
});

const { setSetting } = await import("../config.js");
const { registerSettingsTasksRoutes } = await import("./settings-tasks.js");
const { registerYoutubeRoutes } = await import("./youtube.js");
const { YoutubeStore } = await import("../youtube/store.js");
const { YoutubeWorker } = await import("../youtube/worker.js");

const app = express();
app.use(express.json());
registerSettingsTasksRoutes(app);
const store = new YoutubeStore(new Database(":memory:"));
// Stopped, so no download starts behind the assertions; checks still run on the lane.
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

const videoStatuses = async () =>
  (await call("GET", `/api/youtube/playlists/${PL}/videos`)).body.videos.map(
    (v: { video_id: string; status: string; skip_kind: string | null }) => [v.video_id, v.status, v.skip_kind],
  );

test("preview parses a pasted share link and summarises the listing", async () => {
  const { status, body } = await call("POST", "/api/youtube/playlists/preview", {
    url: `https://youtube.com/playlist?list=${PL}&si=abc123`,
  });
  assert.equal(status, 200);
  assert.deepEqual(body, {
    id: PL,
    title: "AI",
    channel: "Ada",
    channelId: null,
    availability: "unlisted",
    count: 3,
    unavailable: 1,
    followed: false,
    name: "AI",
    folder: "Ada/AI",
    shared: false,
    entries: [
      { posted: "2026-09-30", durationS: 148, kind: null },
      { posted: "2025-06-30", durationS: 5798, kind: null },
    ],
  });
});

test("a channel link previews and follows the channel's uploads", async () => {
  const listing = process.env.FAKE_YTDLP_STDOUT;
  process.env.FAKE_YTDLP_STDOUT = JSON.stringify({
    id: "UUXuqSBlHAE6Xw-yeJA0Tunw",
    channel_id: "UCXuqSBlHAE6Xw-yeJA0Tunw",
    title: "Uploads from Linus Tech Tips",
    channel: "Linus Tech Tips",
    availability: "public",
    playlist_count: 1,
    entries: [{ id: "uXspbC2srEQ", title: "A video", duration: 600, timestamp: ts("2026-09-30") }],
  });
  try {
    const preview = await call("POST", "/api/youtube/playlists/preview", {
      url: "https://www.youtube.com/@LinusTechTips",
      kind: "channel",
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.id, "UUXuqSBlHAE6Xw-yeJA0Tunw");
    assert.equal(preview.body.title, "Linus Tech Tips");
    assert.equal(preview.body.folder, "Linus Tech Tips/Videos");
    // The fake lists the same video as a video, a Short and a live stream; it is kept once, as a video.
    assert.deepEqual(
      preview.body.entries.map((e: { kind: string }) => e.kind),
      ["video"],
    );

    const followed = await call("POST", "/api/youtube/playlists", {
      url: preview.body.id,
      title: preview.body.title,
      backfill: { kind: "none" },
    });
    assert.equal(followed.status, 201);
    assert.equal(followed.body.id, "UUXuqSBlHAE6Xw-yeJA0Tunw");
    await call("DELETE", "/api/youtube/playlists/UUXuqSBlHAE6Xw-yeJA0Tunw");
  } finally {
    process.env.FAKE_YTDLP_STDOUT = listing;
  }
});

test("a channel preview rejects a playlist link, and a playlist preview a channel link", async () => {
  const channel = await call("POST", "/api/youtube/playlists/preview", {
    url: `https://youtube.com/playlist?list=${PL}`,
    kind: "channel",
  });
  assert.equal(channel.status, 400);
  assert.equal(channel.body.error, "Paste a link to a YouTube channel");
  const playlist = await call("POST", "/api/youtube/playlists/preview", {
    url: "https://www.youtube.com/@LinusTechTips",
  });
  assert.equal(playlist.status, 400);
  assert.equal(playlist.body.error, "Paste a link to a YouTube playlist");
});

test("preview and follow reject a link without a playlist", async () => {
  const preview = await call("POST", "/api/youtube/playlists/preview", {
    url: "https://www.youtube.com/watch?v=uXspbC2srEQ",
  });
  assert.deepEqual(preview, { status: 400, body: { error: "Paste a link to a YouTube playlist" } });
  const follow = await call("POST", "/api/youtube/playlists", {
    url: "https://example.com/playlist?list=PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8",
  });
  assert.deepEqual(follow, { status: 400, body: { error: "Paste a link to a YouTube playlist" } });
});

test("a follow refuses the removed Added since backfill", async () => {
  const follow = await call("POST", "/api/youtube/playlists", {
    url: PL,
    title: "AI",
    backfill: { kind: "added_since", date: "2026-09-01" },
  });
  assert.deepEqual(follow, { status: 400, body: { error: "backfill.kind must be all, none or posted_since" } });
});

test("a follow refuses a second-brain choice that is not true or false", async () => {
  const follow = await call("POST", "/api/youtube/playlists", { url: PL, title: "AI", secondBrainExport: "yes" });
  assert.deepEqual(follow, { status: 400, body: { error: "secondBrainExport must be true or false" } });
});

test("following with backfill None stores every listed video without queueing old ones", async () => {
  const follow = await call("POST", "/api/youtube/playlists", {
    url: `https://www.youtube.com/playlist?list=${PL}`,
    title: "AI",
    backfill: { kind: "none" },
    media: { type: "audio", format: "m4a" },
  });
  assert.equal(follow.status, 201);
  assert.equal(follow.body.folder, "AI");
  assert.equal(follow.body.secondBrainExport, false);
  assert.deepEqual((await call("GET", "/api/youtube/second-brain")).body, { folders: [], withheld: [] });

  // Joins the check the follow started.
  const sync = await call("POST", `/api/youtube/playlists/${PL}/sync`);
  assert.equal(sync.status, 200);
  assert.equal(sync.body.total, 3);

  assert.deepEqual(await videoStatuses(), [
    ["uXspbC2srEQ", "skipped", "before_start"],
    ["LKsEieYbUz4", "unavailable", null],
    ["qN6OM1IzjIE", "skipped", "before_start"],
  ]);
  const list = await call("GET", "/api/youtube/playlists");
  const [summary] = list.body.playlists;
  assert.deepEqual(summary.counts, { total: 3, removed: 0, byStatus: { skipped: 2, unavailable: 1 }, byKind: {} });
  assert.equal(summary.sync.availability, "unlisted");
  assert.equal(summary.sync.lastError, null);
  assert.equal(summary.sync.checking, false);

  const again = await call("POST", "/api/youtube/playlists", { url: PL, title: "AI" });
  assert.deepEqual(again, { status: 409, body: { error: "This playlist is already followed" } });
});

test("changing the backfill releases the videos it now keeps", async () => {
  const change = await call("POST", `/api/youtube/playlists/${PL}/backfill`, {
    backfill: { kind: "posted_since", date: "2026-01-01" },
  });
  assert.deepEqual(change, { status: 200, body: { ok: true, kept: 0, released: 1, skipped: 0 } });
  assert.deepEqual((await videoStatuses())[0], ["uXspbC2srEQ", "queued", null]);
  const [summary] = (await call("GET", "/api/youtube/playlists")).body.playlists;
  assert.deepEqual(summary.backfill, { kind: "posted_since", date: "2026-01-01" });
});

test("row actions move a video by the action table and refuse the rest", async () => {
  const skip = await call("POST", "/api/youtube/videos/uXspbC2srEQ/skip");
  assert.deepEqual([skip.status, skip.body.status, skip.body.skip_kind], [200, "skipped", "user"]);
  const download = await call("POST", "/api/youtube/videos/uXspbC2srEQ/download");
  assert.deepEqual(
    [download.status, download.body.status, typeof download.body.user_queued_at],
    [200, "queued", "string"],
  );
  assert.deepEqual(await call("POST", "/api/youtube/videos/uXspbC2srEQ/retry"), {
    status: 409,
    body: { error: "Video uXspbC2srEQ cannot move from queued to queued" },
  });
  assert.deepEqual(await call("POST", "/api/youtube/videos/uXspbC2srEQ/rerun"), {
    status: 409,
    body: { error: "Video uXspbC2srEQ cannot move from queued to queued" },
  });
  const now = new Date().toISOString();
  for (const status of ["downloading", "transcribing", "translating", "done"] as const)
    store.setStatus("uXspbC2srEQ", status, { now });
  const rerun = await call("POST", "/api/youtube/videos/uXspbC2srEQ/rerun");
  assert.deepEqual([rerun.status, rerun.body.status], [200, "queued"]);
  assert.deepEqual(await call("POST", "/api/youtube/videos/uXspbC2srEQ/delete"), {
    status: 404,
    body: { error: "Unknown action" },
  });
  assert.deepEqual(await call("POST", "/api/youtube/videos/not-a-video/skip"), {
    status: 404,
    body: { error: "Unknown video" },
  });
});

test("cookies are stored with mode 0600 and only their presence is ever reported", async () => {
  const bad = await call("PUT", "/api/youtube/cookies", { content: "hello" });
  assert.deepEqual(bad, { status: 400, body: { error: "This is not a cookies.txt file in Netscape format" } });

  const jar = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tsecret-session\n";
  const put = await call("PUT", "/api/youtube/cookies", { content: jar });
  assert.equal(put.status, 200);
  assert.equal(put.body.present, true);
  const file = path.join(root, "data", "youtube", "cookies.txt");
  assert.equal(fs.readFileSync(file, "utf8"), jar);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const status = (await call("GET", "/api/youtube/status")).body;
  assert.deepEqual(Object.keys(status.cookies), ["present", "updatedAt"]);
  assert.equal(JSON.stringify(status).includes("secret-session"), false);
  assert.equal(status.cooldown, null);

  assert.deepEqual(await call("DELETE", "/api/youtube/cookies"), {
    status: 200,
    body: { present: false, updatedAt: null },
  });
  assert.equal(fs.existsSync(file), false);
});

test("the download folder setting must stay inside the media folder", async () => {
  const outside = await call("POST", "/api/settings", { youtube_download_dir: "../outside" });
  assert.deepEqual(outside, {
    status: 400,
    body: {
      error: "The YouTube download folder must be a folder inside the media folder",
      invalid: { youtube_download_dir: "The YouTube download folder must be a folder inside the media folder" },
    },
  });
  const tidy = await call("POST", "/api/settings", { youtube_download_dir: " Videos//YouTube/ " });
  assert.deepEqual([tidy.body.ok, tidy.body.rejected], [true, []]);
  assert.equal((await call("GET", "/api/settings")).body.youtube_download_dir, "Videos/YouTube");
});

test("editing changes settings but never the backfill", async () => {
  const edit = await call("PUT", `/api/youtube/playlists/${PL}`, {
    mode: "manual",
    checkEveryMinutes: 360,
    backfill: { kind: "all" },
  });
  assert.equal(edit.status, 200);
  assert.deepEqual(
    [edit.body.mode, edit.body.checkEveryMinutes, edit.body.backfill],
    ["manual", 360, { kind: "posted_since", date: "2026-01-01" }],
  );
  const bad = await call("PUT", `/api/youtube/playlists/${PL}`, { media: { type: "audio", format: "mp3" } });
  assert.deepEqual(bad, { status: 400, body: { error: "media.format must be m4a or opus" } });
});

test("a name the user gives survives every check, and clearing it shows YouTube's title again", async () => {
  const named = await call("PUT", `/api/youtube/playlists/${PL}`, { name: "  Serenity - Talks  " });
  assert.equal(named.status, 200);
  assert.deepEqual(
    [named.body.title, named.body.youtubeTitle, named.body.name],
    ["Serenity - Talks", "AI", "Serenity - Talks"],
  );

  const listing = process.env.FAKE_YTDLP_STDOUT!;
  process.env.FAKE_YTDLP_STDOUT = JSON.stringify({ ...JSON.parse(listing), title: "AI, renamed on YouTube" });
  try {
    assert.equal((await call("POST", `/api/youtube/playlists/${PL}/sync`)).status, 200);
  } finally {
    process.env.FAKE_YTDLP_STDOUT = listing;
  }
  const checked = (await call("GET", "/api/youtube/playlists")).body.playlists.find((p: { id: string }) => p.id === PL);
  assert.deepEqual([checked.title, checked.youtubeTitle], ["Serenity - Talks", "AI, renamed on YouTube"]);

  const cleared = await call("PUT", `/api/youtube/playlists/${PL}`, { name: null });
  assert.deepEqual([cleared.body.title, cleared.body.name], ["AI, renamed on YouTube", null]);
  const same = await call("PUT", `/api/youtube/playlists/${PL}`, { name: "AI, renamed on YouTube" });
  assert.equal(same.body.name, null);
  const bad = await call("PUT", `/api/youtube/playlists/${PL}`, { name: "tab\there" });
  assert.equal(bad.status, 400);
  await call("POST", `/api/youtube/playlists/${PL}/sync`);
});

test("editing never changes the folder: only the folder move does, because it moves the files", async () => {
  const before = (await call("GET", "/api/youtube/playlists")).body.playlists.find((p: { id: string }) => p.id === PL);
  const edit = await call("PUT", `/api/youtube/playlists/${PL}`, { folder: "Elsewhere", mode: before.mode });
  assert.equal(edit.status, 400);
  assert.match(edit.body.error, /folder/i);
  const same = await call("PUT", `/api/youtube/playlists/${PL}`, { folder: before.folder });
  assert.equal(same.status, 200);
  assert.equal(same.body.folder, before.folder);
});

test("the folder moves through its own route, which says what it would do and why it refuses", async () => {
  const preview = await call("POST", `/api/youtube/playlists/${PL}/folder/preview`, { folder: "AI talks" });
  assert.equal(preview.status, 200);
  assert.deepEqual(
    [preview.body.mode, preview.body.folder, preview.body.media.to.endsWith("/AI talks"), preview.body.refusal],
    ["whole", { from: "AI", to: "AI talks" }, true, null],
  );
  const invalid = await call("PUT", `/api/youtube/playlists/${PL}/folder`, { folder: "a/b" });
  assert.deepEqual([invalid.status, invalid.body.code], [400, "invalid_name"]);
  const moved = await call("PUT", `/api/youtube/playlists/${PL}/folder`, { folder: "AI talks" });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.playlist.folder, "AI talks");
  const back = await call("PUT", `/api/youtube/playlists/${PL}/folder`, { folder: "AI" });
  assert.equal(back.body.playlist.folder, "AI");
});

test("a generic title is followed under its channel's name, and a folder another follow uses is refused", async () => {
  const listing = process.env.FAKE_YTDLP_STDOUT!;
  process.env.FAKE_YTDLP_STDOUT = JSON.stringify({
    ...JSON.parse(listing),
    id: "PLlatest0000001",
    title: "Latest",
    channel: "Serenity",
  });
  try {
    const preview = await call("POST", "/api/youtube/playlists/preview", { url: "PLlatest0000001" });
    assert.deepEqual(
      [preview.body.title, preview.body.name, preview.body.folder],
      ["Latest", "Serenity", "Serenity/Latest"],
    );
  } finally {
    process.env.FAKE_YTDLP_STDOUT = listing;
  }
  const taken = await call("POST", "/api/youtube/playlists", { url: "PLlatest0000001", title: "Latest", folder: "ai" });
  assert.deepEqual([taken.status, taken.body.code], [409, "folder_in_use"]);
});

test("selecting a playlist for the second brain lists only its relative note folder", async () => {
  const on = await call("PUT", `/api/youtube/playlists/${PL}`, { secondBrainExport: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.secondBrainExport, true);
  assert.equal(on.body.mode, "manual");
  const [summary] = (await call("GET", "/api/youtube/playlists")).body.playlists;
  assert.equal(summary.secondBrainExport, true);
  assert.deepEqual((await call("GET", "/api/youtube/second-brain")).body, { folders: ["AI"], withheld: [] });

  const bad = await call("PUT", `/api/youtube/playlists/${PL}`, { secondBrainExport: 1 });
  assert.deepEqual(bad, { status: 400, body: { error: "secondBrainExport must be true or false" } });
  // Leaving the field out of an edit keeps the choice.
  assert.equal(
    (await call("PUT", `/api/youtube/playlists/${PL}`, { checkEveryMinutes: 60 })).body.secondBrainExport,
    true,
  );

  const off = await call("PUT", `/api/youtube/playlists/${PL}`, { secondBrainExport: false });
  assert.equal(off.body.secondBrainExport, false);
  assert.deepEqual((await call("GET", "/api/youtube/second-brain")).body, { folders: [], withheld: [] });
});

test("the Settings endpoints never expose or overwrite the playlists", async () => {
  const settings = (await call("GET", "/api/settings")).body;
  assert.equal("youtube_playlists" in settings, false);

  const save = await call("POST", "/api/settings", { youtube_playlists: "[]", youtube_download_dir: "Videos/YouTube" });
  assert.deepEqual([save.body.ok, save.body.rejected], [true, ["youtube_playlists"]]);
  assert.equal((await call("GET", "/api/youtube/playlists")).body.playlists.length, 1);
});

test("unfollowing removes the playlist and later calls report it is not followed", async () => {
  assert.deepEqual(await call("DELETE", `/api/youtube/playlists/${PL}`), { status: 200, body: { ok: true } });
  assert.deepEqual(await call("GET", `/api/youtube/playlists/${PL}/videos`), {
    status: 404,
    body: { error: "This playlist is not followed" },
  });
  assert.deepEqual((await call("GET", "/api/youtube/playlists")).body, { playlists: [], channels: [] });
});

test("following again while the old check still runs syncs with the new settings", async (t) => {
  process.env.FAKE_YTDLP_SLEEP_MS = "300";
  t.after(() => {
    delete process.env.FAKE_YTDLP_SLEEP_MS;
  });
  assert.equal(
    (await call("POST", "/api/youtube/playlists", { url: PL, title: "AI", backfill: { kind: "none" } })).status,
    201,
  );
  assert.equal((await call("DELETE", `/api/youtube/playlists/${PL}`)).status, 200);
  assert.equal(
    (await call("POST", "/api/youtube/playlists", { url: PL, title: "AI", backfill: { kind: "all" } })).status,
    201,
  );

  assert.equal((await call("POST", `/api/youtube/playlists/${PL}/sync`)).status, 200);
  assert.deepEqual(await videoStatuses(), [
    ["uXspbC2srEQ", "queued", null],
    ["LKsEieYbUz4", "unavailable", null],
    ["qN6OM1IzjIE", "queued", null],
  ]);
});

test("the pipeline status says when a shared GPU holds translation and when transcription has no backend", async (t) => {
  const { createJob } = await import("../db.js");
  const { setYoutubeBacklogSource } = await import("../gpu-gate.js");
  t.after(() => {
    setSetting("gpu_shared", "0");
    setYoutubeBacklogSource(() => 0);
  });
  assert.deepEqual(await call("GET", "/api/youtube/pipeline"), {
    status: 200,
    body: {
      gpu: { shared: false, held: false, waitingFor: 0, translationRunning: false },
      transcription: { ready: false, unreachable: false, waiting: 0 },
    },
  });

  setSetting("gpu_shared", "1");
  setYoutubeBacklogSource(() => 3);
  createJob({
    task_id: 1,
    srt_path: path.join(root, "media", "a.en.srt"),
    output_path: path.join(root, "media", "a.eng.srt"),
    video_path: null,
  });
  assert.deepEqual((await call("GET", "/api/youtube/pipeline")).body.gpu, {
    shared: true,
    held: true,
    waitingFor: 3,
    translationRunning: false,
  });
});

test("downloading several picked videos at once moves the ones that can go and counts the rest", async () => {
  // Left out by the backfill, the way picking starts.
  store.setStatus("qN6OM1IzjIE", "skipped", { skipKind: "before_start", now: new Date().toISOString() });
  const batch = await call("POST", `/api/youtube/playlists/${PL}/videos/download`, {
    videoIds: ["qN6OM1IzjIE", "LKsEieYbUz4", "zzzzzzzzzzz"],
  });
  assert.deepEqual(batch, { status: 200, body: { downloaded: 1, refused: 2 } });
  assert.deepEqual((await videoStatuses())[2], ["qN6OM1IzjIE", "queued", null]);
  assert.equal(
    (await call("POST", `/api/youtube/playlists/${PL}/videos/download`, { videoIds: "qN6OM1IzjIE" })).status,
    400,
  );
});

test("a filter change while another is still applied is refused, and the rows end matching the saved filter", async (t) => {
  // The month change looks up the exact date of the video listed 2026-09-30; the lookup takes a while.
  const listing = process.env.FAKE_YTDLP_STDOUT;
  process.env.FAKE_YTDLP_STDOUT = "20260930\n";
  process.env.FAKE_YTDLP_SLEEP_MS = "800";
  process.env.FAKE_YTDLP_SLEEP_WHEN_ARG = "--print";
  t.after(() => {
    process.env.FAKE_YTDLP_STDOUT = listing;
    for (const name of ["FAKE_YTDLP_SLEEP_MS", "FAKE_YTDLP_SLEEP_WHEN_ARG"]) delete process.env[name];
  });
  store.setStatus("uXspbC2srEQ", "skipped", {
    skipKind: "before_start",
    userQueuedAt: null,
    now: new Date().toISOString(),
  });
  const month = { kind: "posted_since", date: "2026-09-01" };
  const slow = call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: month });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(await call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: { kind: "all" } }), {
    status: 409,
    body: { error: "Another change to this playlist's filter is still being applied. Try again when it finishes." },
  });
  assert.deepEqual(await slow, { status: 200, body: { ok: true, kept: 0, released: 1, skipped: 0 } });

  const [summary] = (await call("GET", "/api/youtube/playlists")).body.playlists;
  assert.deepEqual(summary.backfill, month);
  const again = await call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: month });
  assert.deepEqual(again.body, { ok: true, kept: 1, released: 0, skipped: 0 });
});

test("the playlist reports a filter change it can undo, and Undo puts the released videos back without asking YouTube", async (t) => {
  const month = { kind: "posted_since", date: "2026-09-01" };
  store.setStatus("qN6OM1IzjIE", "skipped", {
    skipKind: "before_start",
    userQueuedAt: null,
    now: new Date().toISOString(),
  });
  const widen = await call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: { kind: "all" } });
  assert.deepEqual(widen.body, { ok: true, kept: 1, released: 1, skipped: 0 });
  const { undo } = (await call("GET", "/api/youtube/playlists")).body.playlists[0];
  assert.deepEqual({ ...undo, at: typeof undo.at }, { from: month, at: "string", released: 1, queued: 1 });

  // Every date lookup now fails the way it does while YouTube pushes back.
  process.env.FAKE_YTDLP_FAIL_WHEN_ARG = "--print";
  process.env.FAKE_YTDLP_STDERR = "ERROR: [youtube] x: Sign in to confirm you're not a bot\n";
  process.env.FAKE_YTDLP_EXIT = "1";
  t.after(() => {
    for (const name of ["FAKE_YTDLP_FAIL_WHEN_ARG", "FAKE_YTDLP_STDERR", "FAKE_YTDLP_EXIT"]) delete process.env[name];
  });
  const back = await call("POST", `/api/youtube/playlists/${PL}/backfill/undo`);
  assert.deepEqual(back, { status: 200, body: { ok: true, skipped: 1 } });
  const [summary] = (await call("GET", "/api/youtube/playlists")).body.playlists;
  assert.deepEqual([summary.backfill, summary.undo], [month, null]);
  assert.deepEqual((await videoStatuses())[2], ["qN6OM1IzjIE", "skipped", "before_start"]);
  assert.equal(worker.activeCooldown(), null);
  assert.deepEqual(await call("POST", `/api/youtube/playlists/${PL}/backfill/undo`), {
    status: 409,
    body: { error: "There is no filter change to undo." },
  });
});

test("Undo is refused once none of the videos its change released still waits, and the filter stays", async (t) => {
  const month = { kind: "posted_since", date: "2026-09-01" };
  t.after(async () => {
    store.setStatus("qN6OM1IzjIE", "queued", { now: new Date().toISOString() });
    await call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: month });
  });
  const widen = await call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: { kind: "all" } });
  assert.equal(widen.body.released, 1);
  store.setStatus("qN6OM1IzjIE", "downloading", { now: new Date().toISOString() });
  assert.equal((await call("GET", "/api/youtube/playlists")).body.playlists[0].undo, null);

  assert.deepEqual(await call("POST", `/api/youtube/playlists/${PL}/backfill/undo`), {
    status: 409,
    body: { error: "There is no filter change to undo." },
  });
  assert.deepEqual((await call("GET", "/api/youtube/playlists")).body.playlists[0].backfill, { kind: "all" });
});

test("Undo is refused once the filter change is more than 7 days old, and the filter stays", async (t) => {
  const month = { kind: "posted_since", date: "2026-09-01" };
  t.after(async () => {
    await call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: month });
  });
  const widen = await call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: { kind: "all" } });
  assert.equal(widen.body.released, 1);
  const record = store.getSyncState(PL).undoBackfill!;
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3_600_000).toISOString();
  store.updateSyncState(PL, { undoBackfill: { ...record, at: eightDaysAgo } });
  assert.equal((await call("GET", "/api/youtube/playlists")).body.playlists[0].undo, null);

  assert.deepEqual(await call("POST", `/api/youtube/playlists/${PL}/backfill/undo`), {
    status: 409,
    body: { error: "There is no filter change to undo." },
  });
  assert.equal(store.getSyncState(PL).undoBackfill, null, "the refused Undo deletes the expired record");
  assert.deepEqual((await videoStatuses())[2], ["qN6OM1IzjIE", "queued", null]);
  assert.deepEqual((await call("GET", "/api/youtube/playlists")).body.playlists[0].backfill, { kind: "all" });
});

test("dismissing the Undo leaves the released videos queued and the new filter saved", async () => {
  const month = { kind: "posted_since", date: "2026-09-01" };
  const widen = await call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: { kind: "all" } });
  assert.equal(widen.body.released, 1);
  assert.deepEqual(await call("DELETE", `/api/youtube/playlists/${PL}/backfill/undo`), {
    status: 200,
    body: { ok: true },
  });
  const [summary] = (await call("GET", "/api/youtube/playlists")).body.playlists;
  assert.deepEqual([summary.backfill, summary.undo], [{ kind: "all" }, null]);
  assert.deepEqual((await videoStatuses())[2], ["qN6OM1IzjIE", "queued", null]);
  await call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: month });
});

test("the playlist's sync state counts the videos whose upload date is not confirmed yet", async () => {
  store.setSkipKind("qN6OM1IzjIE", "date_unknown", new Date().toISOString());
  const [summary] = (await call("GET", "/api/youtube/playlists")).body.playlists;
  assert.equal(summary.sync.datesUnconfirmed, 1);
});

test("date retries wait while a filter change is applied and leave its videos to it", async (t) => {
  // The video listed 2025-06-30 waits for its date under Posted since 2026-09-01; the change to June 2025 looks it up.
  const listing = process.env.FAKE_YTDLP_STDOUT;
  Object.assign(process.env, {
    FAKE_YTDLP_STDOUT: "20250630\n",
    FAKE_YTDLP_SLEEP_MS: "800",
    FAKE_YTDLP_SLEEP_WHEN_ARG: "--print",
  });
  t.after(() => {
    process.env.FAKE_YTDLP_STDOUT = listing;
    for (const name of ["FAKE_YTDLP_SLEEP_MS", "FAKE_YTDLP_SLEEP_WHEN_ARG"]) delete process.env[name];
  });
  assert.deepEqual((await videoStatuses())[2], ["qN6OM1IzjIE", "skipped", "date_unknown"]);
  const june = { kind: "posted_since", date: "2025-06-01" };
  const slow = call("POST", `/api/youtube/playlists/${PL}/backfill`, { backfill: june });
  await new Promise((resolve) => setTimeout(resolve, 200));

  await worker.retryDates(PL);
  assert.deepEqual((await videoStatuses())[2], ["qN6OM1IzjIE", "skipped", "date_unknown"]);
  assert.deepEqual(await slow, { status: 200, body: { ok: true, kept: 1, released: 1, skipped: 0 } });
  assert.deepEqual((await videoStatuses())[2], ["qN6OM1IzjIE", "queued", null]);
});

test("a Shorts and live change whose save fails leaves the channel free for the next change", async (t) => {
  const UU = "UUXuqSBlHAE6Xw-yeJA0Tunw";
  const listing = process.env.FAKE_YTDLP_STDOUT;
  process.env.FAKE_YTDLP_STDOUT = JSON.stringify({
    id: UU,
    channel_id: "UCXuqSBlHAE6Xw-yeJA0Tunw",
    title: "Uploads from Chan",
    channel: "Chan",
    availability: "public",
    playlist_count: 1,
    entries: [{ id: "uXspbC2srEQ", title: "A video", duration: 600, timestamp: ts("2026-11-30") }],
  });
  const appDb = (await import("../db.js")).default;
  t.after(() => {
    appDb.exec("DROP TRIGGER IF EXISTS temp.refuse_playlist_save");
    process.env.FAKE_YTDLP_STDOUT = listing;
  });
  assert.equal(
    (await call("POST", "/api/youtube/playlists", { url: UU, title: "Chan", backfill: { kind: "all" } })).status,
    201,
  );
  assert.equal((await call("POST", `/api/youtube/playlists/${UU}/sync`)).status, 200);

  appDb.exec(
    "CREATE TEMP TRIGGER refuse_playlist_save BEFORE UPDATE ON main.youtube_playlists BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const failed = await fetch(`${base}/api/youtube/playlists/${UU}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ include: { shorts: true, live: false } }),
  });
  appDb.exec("DROP TRIGGER temp.refuse_playlist_save");
  assert.notEqual(failed.status, 200);

  assert.equal(
    (await call("PUT", `/api/youtube/playlists/${UU}`, { include: { shorts: true, live: false } })).status,
    200,
  );
  assert.equal(
    (await call("POST", `/api/youtube/playlists/${UU}/backfill`, { backfill: { kind: "none" } })).status,
    200,
  );
});

test("a follow validates all language choices before it creates tasks and reuses a saved target", async () => {
  const url = "PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf";
  const path = "/api/youtube/playlists";
  const before = (await call("GET", "/api/tasks")).body;
  const swahili = { targetLang: "Swahili", langCode: "sw" };
  const invalid = await call("POST", path, {
    url,
    title: "Multilingual",
    subtitleLanguages: [swahili, { targetLang: "Unsafe", langCode: "../bad" }],
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual((await call("GET", "/api/tasks")).body, before);
  const followed = await call("POST", path, {
    url,
    title: "Multilingual",
    subtitleLanguages: [swahili, swahili],
  });
  assert.equal(followed.status, 201);
  assert.equal(followed.body.subtitleTaskIds.length, 1);
  const [id] = followed.body.subtitleTaskIds;
  const edited = await call("PUT", `${path}/${url}`, { subtitleTaskIds: [id], subtitleLanguages: [swahili] });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.subtitleTaskIds, [id]);
  assert.equal((await call("GET", "/api/tasks")).body.length, before.length + 1);
  await call("DELETE", `${path}/${url}`);
});
