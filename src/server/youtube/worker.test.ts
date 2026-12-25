import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-yt-worker-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = path.join(root, "media");
process.env.SUBSMELT_YTDLP_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-yt-dlp.mjs");

const { readPlaylists, removePlaylist, savePlaylist } = await import("./playlists.js");
const { YoutubeStore } = await import("./store.js");
const { YoutubeWorker, youtubeTmpRoot } = await import("./worker.js");
const { CooldownError } = await import("./lanes.js");
const db = await import("../db.js");
const { writeIntent } = await import("./folder-move/intent.js");
type YoutubePlaylist = import("./playlists.js").YoutubePlaylist;
type Store = InstanceType<typeof YoutubeStore>;

const PL = "PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8";
const VID = "qD0_yWgifDM";
const T0 = "2026-09-30T10:00:00.000Z";
const DEST = path.join(root, "media", "YouTube", "AI");
const ARGV = path.join(root, "argv.jsonl");
const FAKE_KEYS = [
  "FAKE_YTDLP_STDOUT",
  "FAKE_YTDLP_STDERR",
  "FAKE_YTDLP_EXIT",
  "FAKE_YTDLP_FAIL_WHEN_ARG",
  "FAKE_YTDLP_SLEEP_MS",
  "FAKE_YTDLP_SLEEP_WHEN_ARG",
  "FAKE_YTDLP_TITLE",
  "FAKE_YTDLP_INFO",
];

const progress = (downloaded: number, filename = "part.m4a") =>
  `[subsmelt-progress] ${JSON.stringify({ status: "downloading", downloaded_bytes: downloaded, total_bytes: 1000, filename })}\n`;

function playlist(overrides: Partial<YoutubePlaylist> = {}): YoutubePlaylist {
  return {
    id: PL,
    title: "AI",
    youtubeTitle: "AI",
    name: null,
    folder: "AI",
    enabled: true,
    mode: "auto",
    backfill: { kind: "none" },
    media: { type: "audio", format: "m4a" },
    captions: "prefer_youtube",
    subtitleTaskIds: [],
    checkEveryMinutes: 60,
    include: { shorts: false, live: false },
    secondBrainExport: false,
    ...overrides,
  };
}

interface Rig {
  store: Store;
  events: [string, Record<string, unknown>][];
  clock: { now: Date };
  worker: InstanceType<typeof YoutubeWorker>;
  restart: () => InstanceType<typeof YoutubeWorker>;
}

/** A followed playlist with one video in `status`, fake yt-dlp settings from `fake`, and a clock the test moves. */
function rig(
  t: { after: (fn: () => void) => void },
  fake: Record<string, string> = {},
  options: { status?: "queued" | "new"; playlist?: Partial<YoutubePlaylist> } = {},
): Rig {
  fs.rmSync(path.join(root, "media"), { recursive: true, force: true });
  fs.rmSync(path.join(root, "data", "youtube"), { recursive: true, force: true });
  fs.rmSync(ARGV, { force: true });
  for (const key of FAKE_KEYS) delete process.env[key];
  Object.assign(process.env, { FAKE_YTDLP_ARGV_FILE: ARGV, FAKE_YTDLP_TITLE: "TED-Ed lesson", ...fake });
  t.after(() => {
    for (const key of FAKE_KEYS) delete process.env[key];
    for (const followed of readPlaylists()) removePlaylist(followed.id);
  });

  savePlaylist(playlist(options.playlist));
  const store = new YoutubeStore(new Database(":memory:"));
  store.applyListing(
    PL,
    [
      {
        videoId: VID,
        title: "How to spot a fake",
        channel: "TED-Ed",
        durationS: 234,
        publishedAt: "2023-10-01",
        position: 1,
        initial: { status: options.status ?? "queued" },
      },
    ],
    { complete: true, now: T0 },
  );
  const events: Rig["events"] = [];
  const clock = { now: new Date(T0) };
  // The subtitle step has its own tests: here a downloaded video stays as the download left it.
  const make = () =>
    new YoutubeWorker(store, {
      now: () => clock.now,
      announce: (event, data) => events.push([event, data]),
      transcribe: () => new Promise(() => undefined),
    });
  return { store, events, clock, worker: make(), restart: make };
}

const ytdlpRuns = (): string[][] =>
  fs.existsSync(ARGV)
    ? fs
        .readFileSync(ARGV, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];
const sortArgs = () => ytdlpRuns().map((args) => args[args.indexOf("-S") + 1]);
const row = (store: Store) => {
  const v = store.getVideo(VID)!;
  return {
    status: v.status,
    attempts: v.attempts,
    reason: v.reason,
    retry_after: v.retry_after,
    media_path: v.media_path,
    skip_kind: v.skip_kind,
  };
};
const leftovers = () => (fs.existsSync(youtubeTmpRoot()) ? fs.readdirSync(youtubeTmpRoot(), { recursive: true }) : []);
const later = (clock: { now: Date }, iso: string) => {
  clock.now = new Date(iso);
};
const DOWNLOADED = {
  status: "transcribing",
  attempts: 0,
  reason: null,
  retry_after: null,
  media_path: `YouTube/AI/TED-Ed lesson.m4a`,
  skip_kind: null,
};

test("a queued video downloads into the playlist folder with progress, a cookie copy, and no scratch files left", async (t) => {
  const { store, events, worker } = rig(t, {
    FAKE_YTDLP_STDOUT: `[download] Destination: x\n${progress(250)}${progress(260)}${progress(500)}${progress(1000)}`,
    FAKE_YTDLP_INFO: JSON.stringify({
      title: "How to spot a fake, exactly",
      channel: "TED-Ed",
      upload_date: "20231015",
      duration: 234.4,
      cookies: "SID=x; Domain=.youtube.com",
    }),
  });
  fs.mkdirSync(path.join(root, "data", "youtube"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "youtube", "cookies.txt"), ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tx\n");

  await worker.drain();

  // Named after the title YouTube gives, not the id yt-dlp saved it under.
  const stem = "How to spot a fake, exactly";
  assert.deepEqual(row(store), { ...DOWNLOADED, media_path: `YouTube/AI/${stem}.m4a` });
  assert.deepEqual(fs.readdirSync(DEST).sort(), [`${stem}.info.json`, `${stem}.m4a`]);
  const info = JSON.parse(fs.readFileSync(path.join(DEST, `${stem}.info.json`), "utf8"));
  assert.deepEqual(Object.keys(info).sort(), ["channel", "duration", "id", "title", "upload_date"]);
  const video = store.getVideo(VID)!;
  assert.deepEqual(
    [video.title, video.published_at, video.duration_s],
    ["How to spot a fake, exactly", "2023-10-15", 234],
  );

  const [args] = ytdlpRuns();
  assert.equal(args[args.indexOf("--cookies") + 1], path.join(root, "data", "youtube", "tmp", VID, "cookies.txt"));
  assert.equal(args[args.length - 1], `https://www.youtube.com/watch?v=${VID}`);
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(events, [
    ["youtube:video", { videoId: VID, playlistId: PL, status: "downloading" }],
    ["youtube:video", { videoId: VID, playlistId: PL, status: "downloading", pct: 25 }],
    ["youtube:video", { videoId: VID, playlistId: PL, status: "downloading", pct: 50 }],
    ["youtube:video", { videoId: VID, playlistId: PL, status: "downloading", pct: 99 }],
    ["youtube:video", { videoId: VID, playlistId: PL, status: "transcribing" }],
  ]);
});

const stoppedMove = () =>
  writeIntent({
    playlistId: PL,
    mode: "whole",
    folder: { from: "AI", to: "Talks" },
    media: { from: "YouTube/AI", to: "YouTube/Talks" },
    notes: { from: "AI", to: "Talks" },
    split: { media: false, notes: false },
    videoIds: [VID],
    entries: [],
  });
const forgetMove = () => db.default.prepare("DELETE FROM youtube_folder_moves").run();

test("only queued videos the download lane can take hold translation on a shared GPU", (t) => {
  t.after(forgetMove);
  const { store, worker } = rig(t);
  assert.equal(worker.whisperBacklog(), 1, "a followed playlist's video counts");

  stoppedMove();
  assert.equal(worker.whisperBacklog(), 0, "a playlist held by a stopped folder move does not");
  forgetMove();

  store.applyListing(PL, [], { complete: true, now: T0 });
  assert.equal(worker.whisperBacklog(), 0, "a video removed from the playlist does not");
  store.applyUserAction(VID, "download", T0);
  assert.equal(worker.whisperBacklog(), 1, "unless the user asked for it");

  removePlaylist(PL);
  assert.equal(worker.whisperBacklog(), 0, "an unfollowed playlist's video does not");
});

test("a playlist whose folder move did not finish downloads nothing until the move is done", async (t) => {
  const { store, worker } = rig(t);
  stoppedMove();
  t.after(forgetMove);

  await worker.drain();
  assert.equal(row(store).status, "queued");
  assert.deepEqual(ytdlpRuns(), []);

  forgetMove();
  await worker.drain();
  assert.deepEqual(row(store), DOWNLOADED);
});

test("a downloaded media file carries its YouTube upload time; its info JSON keeps the time it was written", async (t) => {
  const uploaded = Date.parse("2023-10-15T14:30:07Z");
  const { worker } = rig(t, {
    FAKE_YTDLP_INFO: JSON.stringify({ upload_date: "20231015", timestamp: uploaded / 1000 }),
  });
  const before = Date.now() - 60_000;
  await worker.drain();
  assert.equal(fs.statSync(path.join(DEST, `TED-Ed lesson.m4a`)).mtimeMs, uploaded);
  assert.ok(fs.statSync(path.join(DEST, `TED-Ed lesson.info.json`)).mtimeMs > before);
});

test("a download with only an upload day is dated noon UTC, the same calendar day in every time zone", async (t) => {
  const { worker } = rig(t, { FAKE_YTDLP_INFO: JSON.stringify({ upload_date: "20231015" }) });
  await worker.drain();
  assert.equal(fs.statSync(path.join(DEST, `TED-Ed lesson.m4a`)).mtime.toISOString(), "2023-10-15T12:00:00.000Z");
});

test("HTTP 429 queues the video again and pauses the lane for an hour, then two", async (t) => {
  const tooMany = "ERROR: unable to download video data: HTTP Error 429: Too Many Requests\n";
  const { store, events, clock, worker } = rig(t, { FAKE_YTDLP_STDERR: tooMany, FAKE_YTDLP_EXIT: "1" });

  await worker.drain();
  assert.deepEqual(row(store), {
    status: "queued",
    attempts: 0,
    reason: tooMany.trim(),
    retry_after: null,
    media_path: null,
    skip_kind: null,
  });
  assert.deepEqual(events.at(-1), ["youtube:cooldown", { until: "2026-09-30T11:00:00.000Z", cause: "rate_limited" }]);

  later(clock, "2026-09-30T10:59:00.000Z");
  await worker.drain();
  await assert.rejects(worker.checkPlaylist(playlist()), CooldownError);
  assert.equal(ytdlpRuns().length, 1);

  later(clock, "2026-09-30T11:00:00.000Z");
  await worker.drain();
  assert.equal(ytdlpRuns().length, 2);
  assert.deepEqual(worker.activeCooldown(), { until: "2026-09-30T13:00:00.000Z", cause: "rate_limited", strikes: 2 });

  delete process.env.FAKE_YTDLP_STDERR;
  delete process.env.FAKE_YTDLP_EXIT;
  later(clock, "2026-09-30T13:00:00.000Z");
  await worker.drain();
  assert.equal(row(store).status, "transcribing");
  assert.equal(store.getCooldown(), null);
});

test("a bot check queues the video again under a cooldown that names the cause", async (t) => {
  const { store, worker } = rig(t, {
    FAKE_YTDLP_STDERR: `ERROR: [youtube] ${VID}: Sign in to confirm you’re not a bot. Use --cookies\n`,
    FAKE_YTDLP_EXIT: "1",
  });
  await worker.drain();
  assert.equal(row(store).status, "queued");
  assert.deepEqual(worker.activeCooldown(), { until: "2026-09-30T11:00:00.000Z", cause: "bot_check", strikes: 1 });
});

test("YouTube's soft session limit queues the video again under a cooldown instead of marking it unavailable", async (t) => {
  const soft = `ERROR: [youtube] ${VID}: Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube for up to an hour.\n`;
  const { store, worker } = rig(t, { FAKE_YTDLP_STDERR: soft, FAKE_YTDLP_EXIT: "1" });
  await worker.drain();
  assert.deepEqual(row(store), {
    status: "queued",
    attempts: 0,
    reason: soft.trim(),
    retry_after: null,
    media_path: null,
    skip_kind: null,
  });
  assert.deepEqual(worker.activeCooldown(), { until: "2026-09-30T11:00:00.000Z", cause: "rate_limited", strikes: 1 });
});

test("a premiere waits until the time YouTube gave, then downloads", async (t) => {
  const premiere = `ERROR: [youtube] ${VID}: Premieres in 5 hours\n`;
  const { store, clock, worker } = rig(t, { FAKE_YTDLP_STDERR: premiere, FAKE_YTDLP_EXIT: "1" });

  await worker.drain();
  assert.deepEqual(row(store), {
    status: "waiting",
    attempts: 0,
    reason: premiere.trim(),
    retry_after: "2026-09-30T15:00:00.000Z",
    media_path: null,
    skip_kind: null,
  });

  delete process.env.FAKE_YTDLP_STDERR;
  delete process.env.FAKE_YTDLP_EXIT;
  later(clock, "2026-09-30T14:59:00.000Z");
  await worker.drain();
  assert.deepEqual([row(store).status, ytdlpRuns().length], ["waiting", 1]);
  later(clock, "2026-09-30T15:00:00.000Z");
  await worker.drain();
  assert.deepEqual([row(store).status, ytdlpRuns().length], ["transcribing", 2]);
});

test("a format error retries once without the codec preference", async (t) => {
  const { store, worker } = rig(
    t,
    {
      FAKE_YTDLP_STDERR: `ERROR: [youtube] ${VID}: Requested format is not available. Use --list-formats\n`,
      FAKE_YTDLP_EXIT: "1",
      FAKE_YTDLP_FAIL_WHEN_ARG: "vcodec:",
    },
    { playlist: { media: { type: "video", maxHeight: 720, codec: "h264", container: "mp4" } } },
  );

  await worker.drain();
  assert.deepEqual(row(store), { ...DOWNLOADED, media_path: `YouTube/AI/TED-Ed lesson.mp4` });
  assert.deepEqual(sortArgs(), ["lang,res:720,vcodec:h264,acodec:aac", "lang,res:720"]);
});

test("a format error that survives the retry fails the video", async (t) => {
  const notAvailable = `ERROR: [youtube] ${VID}: Requested format is not available. Use --list-formats\n`;
  const { store, worker } = rig(t, { FAKE_YTDLP_STDERR: notAvailable, FAKE_YTDLP_EXIT: "1" });
  await worker.drain();
  assert.deepEqual(row(store), {
    status: "failed",
    attempts: 0,
    reason: notAvailable.trim(),
    retry_after: null,
    media_path: null,
    skip_kind: null,
  });
  assert.equal(store.getVideo(VID)!.failure_cause, "download_format");
  assert.deepEqual(sortArgs(), ["lang,acodec:m4a", "lang"]);
});

test("other failures back off 10 minutes, 1 hour, 6 hours, and the fourth fails the video", async (t) => {
  const broken = "ERROR: Postprocessing: Conversion failed!\n";
  const { store, clock, worker } = rig(t, { FAKE_YTDLP_STDERR: broken, FAKE_YTDLP_EXIT: "1" });
  const seen: [string, number, string | null, string | null][] = [];
  for (const at of [T0, "2026-09-30T10:10:00.000Z", "2026-09-30T11:10:00.000Z", "2026-09-30T17:10:00.000Z"]) {
    later(clock, at);
    await worker.drain();
    const { status, attempts, retry_after } = row(store);
    seen.push([status, attempts, retry_after, store.getVideo(VID)!.failure_cause]);
  }
  assert.deepEqual(seen, [
    ["queued", 1, "2026-09-30T10:10:00.000Z", "download_failed"],
    ["queued", 2, "2026-09-30T11:10:00.000Z", "download_failed"],
    ["queued", 3, "2026-09-30T17:10:00.000Z", "download_failed"],
    ["failed", 4, null, "download_failed"],
  ]);
  assert.equal(row(store).reason, broken.trim());
});

test("private and members-only videos leave the lane with their own status", async (t) => {
  const cases: [string, [string, string | null]][] = [
    [
      `ERROR: [youtube] ${VID}: Private video. Sign in if you've been granted access to this video\n`,
      ["unavailable", null],
    ],
    [
      `ERROR: [youtube] ${VID}: Join this channel to get access to members-only content like this video\n`,
      ["skipped", "members_only"],
    ],
  ];
  for (const [stderr, expected] of cases) {
    const { store, worker } = rig(t, { FAKE_YTDLP_STDERR: stderr, FAKE_YTDLP_EXIT: "1" });
    await worker.drain();
    assert.deepEqual([row(store).status, row(store).skip_kind], expected);
  }
});

test("manual mode downloads nothing until the user asks for the video", async (t) => {
  const { store, worker } = rig(t, {}, { status: "new", playlist: { mode: "manual" } });
  await worker.drain();
  assert.deepEqual([row(store).status, ytdlpRuns().length], ["new", 0]);
  store.applyUserAction(VID, "download", T0);
  await worker.drain();
  assert.equal(row(store).status, "transcribing");
});

test("stopping mid-download leaves the row for the next boot, which downloads it again", async (t) => {
  const { store, worker, restart } = rig(t, { FAKE_YTDLP_SLEEP_MS: "10000" });
  const running = worker.drain();
  while (!fs.existsSync(path.join(youtubeTmpRoot(), VID, "part", `${VID}.part`)))
    await new Promise((r) => setTimeout(r, 10));
  worker.stop();
  await running;
  assert.equal(row(store).status, "downloading");

  delete process.env.FAKE_YTDLP_SLEEP_MS;
  const next = restart();
  assert.deepEqual(next.reconcile(), { requeued: 1, adopted: 0 });
  await next.drain();
  assert.deepEqual(row(store), DOWNLOADED);
  assert.deepEqual(leftovers(), []);
});

// What a crash leaves behind at each step of a download, as rows and files.
const CRASH_POINTS: {
  name: string;
  files: Record<string, string>;
  /** The name the files end with; the clean title unless the download predates 1.0.5. */
  stem?: string;
  ytdlpRuns: number;
  reconciled: { requeued: number; adopted: number };
}[] = [
  { name: "before yt-dlp started", files: {}, ytdlpRuns: 1, reconciled: { requeued: 1, adopted: 0 } },
  {
    name: "mid-download",
    files: { [`data/youtube/tmp/${VID}/part/${VID}.part`]: "partial", [`data/youtube/tmp/${VID}/cookies.txt`]: "jar" },
    ytdlpRuns: 1,
    reconciled: { requeued: 1, adopted: 0 },
  },
  {
    name: "mid-move, info JSON moved but not the media",
    files: { [`media/YouTube/AI/TED-Ed lesson.info.json`]: JSON.stringify({ id: VID }) },
    ytdlpRuns: 1,
    reconciled: { requeued: 1, adopted: 0 },
  },
  {
    name: "mid cross-filesystem copy of the media",
    files: {
      [`media/YouTube/AI/TED-Ed lesson.info.json`]: JSON.stringify({ id: VID }),
      [`media/YouTube/AI/TED-Ed lesson.m4a.subsmelt-partial`]: "med",
    },
    ytdlpRuns: 1,
    reconciled: { requeued: 1, adopted: 0 },
  },
  {
    name: "after the move, before the row was updated",
    files: {
      [`media/YouTube/AI/TED-Ed lesson.info.json`]: JSON.stringify({
        id: VID,
        title: "How to spot a fake, exactly",
        upload_date: "20231015",
      }),
      [`media/YouTube/AI/TED-Ed lesson.m4a`]: "media",
    },
    ytdlpRuns: 0,
    reconciled: { requeued: 1, adopted: 1 },
  },
  {
    name: "after the move of a download named before 1.0.5, before the row was updated",
    files: {
      [`media/YouTube/AI/TED-Ed lesson [${VID}].info.json`]: JSON.stringify({
        title: "How to spot a fake, exactly",
        upload_date: "20231015",
      }),
      [`media/YouTube/AI/TED-Ed lesson [${VID}].m4a`]: "media",
    },
    stem: `TED-Ed lesson [${VID}]`,
    ytdlpRuns: 0,
    reconciled: { requeued: 1, adopted: 1 },
  },
];

for (const point of CRASH_POINTS) {
  test(`a crash ${point.name} converges after restart, and reconciling again changes nothing`, async (t) => {
    const { store, restart } = rig(t);
    store.setStatus(VID, "downloading", { now: T0 });
    for (const [file, content] of Object.entries(point.files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }

    const worker = restart();
    assert.deepEqual(worker.reconcile(), point.reconciled);
    assert.deepEqual(leftovers(), []);
    await worker.drain();
    assert.deepEqual(worker.reconcile(), { requeued: 0, adopted: 0 });

    const stem = point.stem ?? "TED-Ed lesson";
    assert.deepEqual(row(store), { ...DOWNLOADED, media_path: `YouTube/AI/${stem}.m4a` });
    assert.deepEqual(fs.readdirSync(DEST).sort(), [`${stem}.info.json`, `${stem}.m4a`]);
    assert.equal(ytdlpRuns().length, point.ytdlpRuns);
    if (point.reconciled.adopted)
      assert.deepEqual(
        [store.getVideo(VID)!.title, store.getVideo(VID)!.published_at],
        ["How to spot a fake, exactly", "2023-10-15"],
      );
  });
}

test("kick keeps taking videos from the lane until none is left", async (t) => {
  const { store, worker } = rig(t);
  store.applyListing(
    PL,
    [
      {
        videoId: "uXspbC2srEQ",
        title: "Introducing dots",
        channel: "OpenAI",
        durationS: 148,
        publishedAt: "2026-09-30",
        position: 2,
        initial: { status: "queued" },
      },
    ],
    { complete: false, now: T0 },
  );
  worker.kick();
  worker.kick();
  const statuses = () => [store.getVideo(VID)!.status, store.getVideo("uXspbC2srEQ")!.status];
  for (let i = 0; i < 500 && statuses().some((s) => s !== "transcribing"); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(statuses(), ["transcribing", "transcribing"]);
  assert.equal(ytdlpRuns().length, 2);
});

test("a playlist check does not wait behind a download that is still running", async (t) => {
  const { store, worker } = rig(t, {
    FAKE_YTDLP_SLEEP_MS: "3000",
    FAKE_YTDLP_SLEEP_WHEN_ARG: "--write-info-json",
    FAKE_YTDLP_STDOUT: JSON.stringify({
      id: PL,
      title: "AI",
      playlist_count: 1,
      entries: [{ id: VID, title: "How to spot a fake", duration: 234 }],
    }),
  });
  const downloading = worker.drain();
  while (!fs.existsSync(path.join(youtubeTmpRoot(), VID, "part", `${VID}.part`)))
    await new Promise((r) => setTimeout(r, 10));

  const result = await worker.checkPlaylist(playlist());
  assert.equal(result.total, 1);
  assert.equal(row(store).status, "downloading", "the check finished while the download still ran");
  await downloading;
});

test("a cooldown a check starts during a download survives the download's success", async (t) => {
  const { store, worker } = rig(t, {
    FAKE_YTDLP_SLEEP_MS: "1500",
    FAKE_YTDLP_SLEEP_WHEN_ARG: "--write-info-json",
    FAKE_YTDLP_FAIL_WHEN_ARG: "--flat-playlist",
    FAKE_YTDLP_STDERR: "ERROR: [youtube:tab] HTTP Error 429: Too Many Requests\n",
    FAKE_YTDLP_EXIT: "1",
  });
  const downloading = worker.drain();
  while (!fs.existsSync(path.join(youtubeTmpRoot(), VID, "part", `${VID}.part`)))
    await new Promise((r) => setTimeout(r, 10));

  await assert.rejects(worker.checkPlaylist(playlist()), /429/);
  await downloading;
  assert.equal(row(store).status, "transcribing");
  assert.deepEqual(worker.activeCooldown(), { until: "2026-09-30T11:00:00.000Z", cause: "rate_limited", strikes: 1 });
});

test("a playlist check that YouTube refuses with 429 starts the cooldown", async (t) => {
  const { worker } = rig(t, {
    FAKE_YTDLP_STDERR: "ERROR: [youtube:tab] HTTP Error 429: Too Many Requests\n",
    FAKE_YTDLP_EXIT: "1",
  });
  await assert.rejects(worker.checkPlaylist(playlist()), {
    message: "ERROR: [youtube:tab] HTTP Error 429: Too Many Requests",
  });
  assert.deepEqual(worker.activeCooldown(), { until: "2026-09-30T11:00:00.000Z", cause: "rate_limited", strikes: 1 });
});

const undatedListing = JSON.stringify({
  id: PL,
  title: "AI",
  playlist_count: 2,
  entries: [
    { id: "uXspbC2srEQ", title: "Introducing dots", duration: 148 },
    { id: "BHPDsGVciDk", title: "Best AI Release of 2026", duration: 727 },
  ],
});

test("a bot check on a posted-since date lookup stops the sync and starts the cooldown", async (t) => {
  const { worker } = rig(t, {
    FAKE_YTDLP_STDOUT: undatedListing,
    FAKE_YTDLP_STDERR: "ERROR: [youtube] uXspbC2srEQ: Sign in to confirm you're not a bot\n",
    FAKE_YTDLP_EXIT: "1",
    FAKE_YTDLP_FAIL_WHEN_ARG: "%(upload_date)s",
  });
  const posted = playlist({ backfill: { kind: "posted_since", date: "2026-09-01" } });
  savePlaylist(posted);

  await assert.rejects(worker.checkPlaylist(posted, { asNewFollow: true }), {
    message: "ERROR: [youtube] uXspbC2srEQ: Sign in to confirm you're not a bot",
  });
  assert.deepEqual(worker.activeCooldown(), { until: "2026-09-30T11:00:00.000Z", cause: "bot_check", strikes: 1 });
  assert.equal(ytdlpRuns().length, 2);
});

test("a posted-since date lookup that fails for another reason keeps the sync going", async (t) => {
  const { store, worker } = rig(t, {
    FAKE_YTDLP_STDOUT: undatedListing,
    FAKE_YTDLP_STDERR: "ERROR: [youtube] uXspbC2srEQ: Video unavailable\n",
    FAKE_YTDLP_EXIT: "1",
    FAKE_YTDLP_FAIL_WHEN_ARG: "%(upload_date)s",
  });
  const posted = playlist({ backfill: { kind: "posted_since", date: "2026-09-01" } });
  savePlaylist(posted);

  const result = await worker.checkPlaylist(posted, { asNewFollow: true });
  assert.equal(result.total, 2);
  assert.equal(worker.activeCooldown(), null);
  assert.equal(ytdlpRuns().length, 3);
  assert.deepEqual(
    ["uXspbC2srEQ", "BHPDsGVciDk"].map((id) => [store.getVideo(id)!.status, store.getVideo(id)!.skip_kind]),
    [
      ["skipped", "date_unknown"],
      ["skipped", "date_unknown"],
    ],
  );
});

test("Check now answers once the listing is stored, and a cooldown in the date lookups after it leaves the check successful", async (t) => {
  const { store, worker } = rig(t, {
    FAKE_YTDLP_STDOUT: undatedListing,
    FAKE_YTDLP_STDERR: "ERROR: [youtube] uXspbC2srEQ: Video unavailable\n",
    FAKE_YTDLP_EXIT: "1",
    FAKE_YTDLP_FAIL_WHEN_ARG: "%(upload_date)s",
  });
  const posted = playlist({ backfill: { kind: "posted_since", date: "2026-09-01" } });
  savePlaylist(posted);
  await worker.checkPlaylist(posted, { asNewFollow: true });

  // YouTube now answers date lookups slowly, and with 429.
  Object.assign(process.env, {
    FAKE_YTDLP_STDERR: "ERROR: [youtube] uXspbC2srEQ: HTTP Error 429: Too Many Requests\n",
    FAKE_YTDLP_SLEEP_MS: "1500",
    FAKE_YTDLP_SLEEP_WHEN_ARG: "%(upload_date)s",
  });
  const started = Date.now();
  const result = await worker.checkPlaylist(posted);
  assert.ok(Date.now() - started < 1000, "answered before any date lookup finished");
  assert.equal(result.total, 2);

  for (let waited = 0; !worker.activeCooldown() && waited < 5000; waited += 50)
    await new Promise((r) => setTimeout(r, 50));
  assert.equal(worker.activeCooldown()?.cause, "rate_limited");
  assert.equal(store.getSyncState(PL).lastError, null, "the check stays successful");
  assert.deepEqual(
    ["uXspbC2srEQ", "BHPDsGVciDk"].map((id) => store.getVideo(id)!.skip_kind),
    ["date_unknown", "date_unknown"],
  );
});

const errors = () => db.getLogs({ level: "error", category: "youtube" }).map((log) => log.message);

test("downloads into a folder in the container's own filesystem go ahead, and the first logs an error naming the folder", async (t) => {
  const mountinfo = path.join(root, "mountinfo");
  fs.writeFileSync(mountinfo, "1361 1199 0:330 / / rw,relatime - overlay overlay rw\n");
  process.env.SUBSMELT_MOUNTINFO = mountinfo;
  t.after(() => delete process.env.SUBSMELT_MOUNTINFO);
  const { store, worker } = rig(t);
  db.default.prepare("DELETE FROM logs").run();

  await worker.drain();

  assert.deepEqual(row(store), DOWNLOADED);
  store.applyListing(
    PL,
    [
      {
        videoId: "BHPDsGVciDk",
        title: "A second lesson",
        channel: "TED-Ed",
        durationS: 120,
        publishedAt: "2023-10-02",
        position: 2,
        initial: { status: "queued" },
      },
    ],
    { complete: false, now: T0 },
  );
  await worker.drain();

  assert.equal(store.getVideo("BHPDsGVciDk")!.status, "transcribing");
  assert.deepEqual(errors(), [
    "Download folder YouTube/AI is not on a mounted volume: files written there stay inside the container and are lost when it is recreated",
  ]);
});

test("a download into a mounted folder logs no error", async (t) => {
  const mountinfo = path.join(root, "mountinfo");
  fs.writeFileSync(
    mountinfo,
    `1361 1199 0:330 / / rw,relatime - overlay overlay rw\n1380 1361 253:1 /x ${path.join(root, "media")} rw - ext4 /dev/sda rw\n`,
  );
  process.env.SUBSMELT_MOUNTINFO = mountinfo;
  t.after(() => delete process.env.SUBSMELT_MOUNTINFO);
  const { worker } = rig(t);
  db.default.prepare("DELETE FROM logs").run();

  await worker.drain();

  assert.deepEqual(errors(), []);
});

test("a video on another filesystem than the media folder is copied without blocking the server", async (t) => {
  const { store, worker } = rig(t);
  const { renameSync: rename, copyFileSync: copy } = fs;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (from.startsWith(youtubeTmpRoot()))
      throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    rename(from, to);
  });
  t.mock.method(fs, "copyFileSync", (from: string, to: string) => {
    if (to.startsWith(DEST)) throw new Error("a synchronous copy stops every request until the video is written");
    copy(from, to);
  });

  await worker.drain();

  assert.equal(row(store).status, "transcribing");
  assert.ok(fs.statSync(path.join(root, "media", row(store).media_path!)).size > 0);
  assert.deepEqual(
    fs.readdirSync(DEST).filter((name) => name.endsWith(".subsmelt-partial")),
    [],
  );
  assert.deepEqual(leftovers(), []);
});
