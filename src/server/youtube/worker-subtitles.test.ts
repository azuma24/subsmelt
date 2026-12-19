import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import express from "express";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-yt-subs-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = path.join(root, "media");
process.env.SUBSMELT_YTDLP_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-yt-dlp.mjs");

const config = await import("../config.js");
const NOTES = path.join(root, "notes");
fs.mkdirSync(NOTES, { recursive: true });
const db = await import("../db.js");
const { readPlaylists, removePlaylist, savePlaylist } = await import("./playlists.js");
const { YoutubeStore } = await import("./store.js");
const { YoutubeWorker, youtubeTmpRoot } = await import("./worker.js");
const { CooldownError } = await import("./lanes.js");
const { transcriptionHistory } = await import("../transcription-history.js");
const gate = await import("../gpu-gate.js");
const { registerYoutubeRoutes } = await import("../routes/youtube.js");
const { SHORT_REQUEST_TIMEOUT_MS } = await import("../transcription/http-shared.js");
const { whisperWait } = await import("../transcription/backend-wait.js");
type Store = InstanceType<typeof YoutubeStore>;
type TranscribeRequest = import("./subtitles.js").TranscribeRequest;

const PL = "PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8";
const VID = "iSn77jvjojA";
const T0 = "2026-10-01T10:00:00.000Z";
const DEST = path.join(root, "media", "YouTube", "AI");
const STEM = path.join(DEST, `Short talk [${VID}]`);
const ARGV = path.join(root, "argv.jsonl");
const FAKE_KEYS = [
  "FAKE_YTDLP_NO_SUBS",
  "FAKE_YTDLP_STDERR",
  "FAKE_YTDLP_EXIT",
  "FAKE_YTDLP_FAIL_WHEN_ARG",
  "FAKE_YTDLP_SUB_CONTENT",
  "FAKE_YTDLP_INFO",
];
const CUE = (text: string) => `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;

for (const task of [...config.getTasks()]) config.deleteTask(task.id);
const task = (target_lang: string, lang_code: string) =>
  Number(
    config.createTask({ source_lang: "Automatic", target_lang, output_pattern: `{{name}}.${lang_code}.srt`, lang_code })
      .lastInsertRowid,
  );
const ENG = task("English", "eng");
const CHT = task("Traditional Chinese", "cht");
const JPN = task("Japanese", "jpn");

interface Rig {
  store: Store;
  worker: InstanceType<typeof YoutubeWorker>;
  events: [string, Record<string, unknown>][];
  clock: { now: Date };
  queueStarts: string[];
  whisper: TranscribeRequest[];
}

/**
 * A playlist picking `taskIds`, one video just downloaded whose info JSON says
 * `info`, a fake Whisper that writes an SRT and reports `detected`, and a
 * translation queue that only records its starts.
 */
function rig(
  t: { after: (fn: () => void) => void },
  opts: {
    taskIds: number[];
    info: Record<string, unknown>;
    captions?: import("../../shared/youtube.js").CaptionSource;
    downloadVideo?: boolean;
    fake?: Record<string, string>;
    detected?: string | null;
    whisperFails?: string;
    notesRoot?: string;
  },
): Rig {
  fs.rmSync(path.join(root, "media"), { recursive: true, force: true });
  fs.rmSync(ARGV, { force: true });
  db.default.prepare("DELETE FROM jobs").run();
  db.default.prepare("DELETE FROM logs").run();
  for (const key of FAKE_KEYS) delete process.env[key];
  Object.assign(process.env, { FAKE_YTDLP_ARGV_FILE: ARGV, ...opts.fake });
  t.after(() => {
    for (const key of FAKE_KEYS) delete process.env[key];
    for (const followed of readPlaylists()) removePlaylist(followed.id);
  });
  savePlaylist({
    id: PL,
    title: "AI",
    youtubeTitle: "AI",
    name: null,
    folder: "AI",
    enabled: true,
    mode: "auto",
    backfill: { kind: "none" },
    media: opts.downloadVideo
      ? { type: "video", maxHeight: 1080, codec: "h264", container: "mp4" }
      : { type: "audio", format: "m4a" },
    captions: opts.captions ?? "prefer_youtube",
    subtitleTaskIds: opts.taskIds,
    checkEveryMinutes: 60,
    include: { shorts: false, live: false },
    secondBrainExport: false,
  });
  const store = new YoutubeStore(new Database(":memory:"), { notesRoot: opts.notesRoot ?? NOTES });
  store.applyListing(
    PL,
    [
      {
        videoId: VID,
        title: "Short talk",
        channel: "AI",
        durationS: 45,
        publishedAt: "2026-09-30",
        position: 1,
        initial: { status: "queued" },
      },
    ],
    { complete: true, now: T0 },
  );
  const events: Rig["events"] = [];
  const clock = { now: new Date(T0) };
  const queueStarts: string[] = [];
  const whisper: TranscribeRequest[] = [];
  const worker = new YoutubeWorker(store, {
    now: () => clock.now,
    announce: (event, data) => events.push([event, data]),
    queue: { start: () => queueStarts.push("start"), startHeld: () => undefined, running: () => false },
    transcribe: async (req, onProgress) => {
      whisper.push(req);
      if (opts.whisperFails) throw new Error(opts.whisperFails);
      onProgress(50);
      const out = `${req.mediaPath.slice(0, -path.extname(req.mediaPath).length)}.srt`;
      fs.writeFileSync(out, CUE("whisper"));
      return { outputPath: out, language: opts.detected ?? null, model: "small" };
    },
  });
  if (opts.downloadVideo) {
    process.env.FAKE_YTDLP_INFO = JSON.stringify(opts.info);
    return { store, worker, events, clock, queueStarts, whisper };
  }
  // What the download step leaves: the media file and its info JSON in the playlist folder.
  fs.mkdirSync(DEST, { recursive: true });
  fs.writeFileSync(`${STEM}.m4a`, "media");
  fs.writeFileSync(`${STEM}.info.json`, JSON.stringify({ id: VID, title: "Short talk", ...opts.info }));
  store.setStatus(VID, "downloading", { now: T0 });
  store.setStatus(VID, "transcribing", { now: T0, mediaPath: `YouTube/AI/Short talk [${VID}].m4a` });
  return { store, worker, events, clock, queueStarts, whisper };
}

const ytdlpRuns = () =>
  fs.existsSync(ARGV)
    ? fs
        .readFileSync(ARGV, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as string[])
    : [];
const captionRuns = () =>
  ytdlpRuns()
    .filter((args) => args.includes("--skip-download"))
    .map((args) => args[args.indexOf("--sub-langs") + 1]);
const filesOnDisk = () =>
  Object.fromEntries(
    fs
      .readdirSync(DEST)
      .filter((n) => n.endsWith(".srt"))
      .sort()
      .map((n) => [n, fs.readFileSync(path.join(DEST, n), "utf8")]),
  );
const jobs = () =>
  db.getJobs().map((j) => [j.task_id, path.basename(j.srt_path), path.basename(j.output_path), j.status]);
const warnings = () => db.getLogs({ level: "warn", category: "youtube" }).map((log) => log.message);
const infos = () => db.getLogs({ level: "info", category: "youtube" }).map((log) => log.message);
const plan = (store: Store) => JSON.parse(store.getVideo(VID)!.subtitle_plan ?? "null");
const row = (store: Store) => {
  const v = store.getVideo(VID)!;
  return {
    status: v.status,
    attempts: v.attempts,
    reason: v.reason,
    retry_after: v.retry_after,
    subtitle_path: v.subtitle_path,
  };
};

test("no subtitles are made for a playlist whose folder move did not finish, and they are once it has", async (t) => {
  const { store, worker } = rig(t, {
    taskIds: [ENG],
    info: { language: "en", subtitles: { en: [{}] } },
  });
  const { writeIntent } = await import("./folder-move/intent.js");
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
  t.after(forgetMove);

  await worker.drainSubtitles();
  assert.deepEqual([captionRuns(), row(store).status, filesOnDisk()], [[], "transcribing", {}]);

  forgetMove();
  await worker.drainSubtitles();
  assert.deepEqual(
    [captionRuns(), row(store).subtitle_path],
    [["^en$"], "YouTube/AI/Short talk [iSn77jvjojA].eng.srt"],
  );
});

test("creator captions give the transcript and one language, the same language is copied, and the rest becomes a translation job", async (t) => {
  const { store, worker, events, queueStarts, whisper } = rig(t, {
    taskIds: [ENG, CHT, JPN],
    info: { language: "en", subtitles: { en: [{}], "zh-Hant": [{}], live_chat: [{}] } },
  });

  await worker.drainSubtitles();

  assert.deepEqual(captionRuns(), ["^en$", "^zh-Hant$"]);
  assert.deepEqual(whisper, []);
  assert.deepEqual(filesOnDisk(), {
    "Short talk [iSn77jvjojA].cht.srt": CUE("caption zh-Hant"),
    // The transcript is already the English task's output: one file, nothing copied.
    "Short talk [iSn77jvjojA].eng.srt": CUE("caption en"),
  });
  assert.deepEqual(jobs(), [[JPN, "Short talk [iSn77jvjojA].eng.srt", "Short talk [iSn77jvjojA].jpn.srt", "pending"]]);
  assert.deepEqual(queueStarts, ["start"]);
  assert.deepEqual(row(store), {
    status: "translating",
    attempts: 0,
    reason: null,
    retry_after: null,
    subtitle_path: "YouTube/AI/Short talk [iSn77jvjojA].eng.srt",
  });
  assert.deepEqual(fs.existsSync(youtubeTmpRoot()) ? fs.readdirSync(youtubeTmpRoot()) : [], []);
  assert.deepEqual(plan(store), {
    spoken: "en",
    routes: [
      { taskId: ENG, kind: "same" },
      { taskId: CHT, kind: "captions" },
      { taskId: JPN, kind: "translate" },
    ],
  });
  assert.equal(store.getVideo(VID)!.transcript_source, "youtube_captions");

  await worker.finishTranslated();
  assert.equal(store.getVideo(VID)!.status, "translating", "a pending translation keeps the video translating");

  db.updateJob(db.getJobs()[0].id, { status: "done" });
  await worker.finishTranslated();
  assert.equal(store.getVideo(VID)!.status, "done");
  assert.deepEqual(
    events.map(([name, data]) => [name, data.status ?? data.notePath]),
    [
      ["youtube:video", "translating"],
      ["youtube:note", "AI/Short talk (iSn77jvjojA).md"],
      ["youtube:video", "done"],
    ],
  );
  assert.ok(
    fs.existsSync(path.join(NOTES, "AI", "Short talk (iSn77jvjojA).md")),
    "the note is written before the video is done",
  );
});

test("without captions Whisper transcribes, its detected language names the transcript, and a video needing no translation finishes at once", async (t) => {
  const { store, worker, events, queueStarts, whisper } = rig(t, { taskIds: [JPN], info: {}, detected: "ja" });

  await worker.drainSubtitles();

  assert.deepEqual(whisper, [{ mediaPath: `${STEM}.m4a`, language: "auto" }]);
  assert.deepEqual(filesOnDisk(), {
    "Short talk [iSn77jvjojA].jpn.srt": CUE("whisper"),
  });
  assert.deepEqual([jobs(), queueStarts], [[], []]);
  assert.equal(store.getVideo(VID)!.status, "done");
  assert.deepEqual(
    events.map(([name, data]) => [name, data.status ?? data.notePath]),
    [
      ["youtube:video", "transcribing"],
      ["youtube:video", "translating"],
      ["youtube:note", "AI/Short talk (iSn77jvjojA).md"],
      ["youtube:video", "done"],
    ],
  );
});

test("Always transcribe ignores creator captions and tells Whisper the spoken language", async (t) => {
  const { worker, whisper } = rig(t, {
    taskIds: [CHT],
    captions: "whisper_only",
    info: { language: "zh-TW", subtitles: { "zh-TW": [{}] } },
  });

  await worker.drainSubtitles();

  assert.deepEqual(captionRuns(), []);
  assert.deepEqual(
    whisper.map((r) => r.language),
    ["zh"],
  );
  assert.deepEqual(Object.keys(filesOnDisk()), [
    "Short talk [iSn77jvjojA].chi.srt",
    "Short talk [iSn77jvjojA].cht.srt",
  ]);
});

test("a caption YouTube turns out not to have falls back to Whisper for the transcript and to a job for the language", async (t) => {
  const { store, worker, whisper } = rig(t, {
    taskIds: [CHT],
    info: { language: "en", subtitles: { en: [{}], "zh-Hant": [{}] } },
    fake: { FAKE_YTDLP_NO_SUBS: "en,zh-Hant" },
    detected: "en",
  });

  await worker.drainSubtitles();

  assert.deepEqual(captionRuns(), ["^en$", "^zh-Hant$"]);
  assert.deepEqual(
    whisper.map((r) => r.language),
    ["en"],
  );
  assert.deepEqual(jobs(), [[CHT, "Short talk [iSn77jvjojA].eng.srt", "Short talk [iSn77jvjojA].cht.srt", "pending"]]);
  assert.deepEqual(plan(store), { spoken: "en", routes: [{ taskId: CHT, kind: "translate" }] });
  assert.equal(store.getVideo(VID)!.transcript_source, "whisper:small");
});

test("a picked task that cannot take a job (restored without its language) gets no translate route", async (t) => {
  db.default.prepare("UPDATE tasks SET restored = 1 WHERE id = ?").run(JPN);
  t.after(() => db.default.prepare("UPDATE tasks SET restored = 0 WHERE id = ?").run(JPN));
  const { store, worker } = rig(t, { taskIds: [JPN], info: { language: "en" }, detected: "en" });

  await worker.drainSubtitles();

  assert.deepEqual(jobs(), []);
  assert.deepEqual(plan(store), { spoken: "en", routes: [] });
});

test("a 429 on a caption waits out the cooldown instead of falling back, and nothing is spent", async (t) => {
  const { store, worker, whisper } = rig(t, {
    taskIds: [ENG],
    info: { language: "en", subtitles: { en: [{}] } },
    fake: {
      FAKE_YTDLP_FAIL_WHEN_ARG: "--skip-download",
      FAKE_YTDLP_STDERR: "ERROR: HTTP Error 429: Too Many Requests\n",
      FAKE_YTDLP_EXIT: "1",
    },
  });

  await worker.drainSubtitles();

  assert.deepEqual(whisper, []);
  const cooldown = store.getCooldown()!;
  assert.equal(cooldown.cause, "rate_limited");
  assert.deepEqual(row(store), {
    status: "transcribing",
    attempts: 0,
    reason: new CooldownError(cooldown).message,
    retry_after: cooldown.until,
    subtitle_path: null,
  });
});

test("a Whisper failure backs off, and the fourth one fails the video", async (t) => {
  const { store, worker, clock } = rig(t, {
    taskIds: [],
    info: {},
    whisperFails: "Transcription backend returned HTTP 500",
  });

  await worker.drainSubtitles();
  assert.deepEqual(row(store), {
    status: "transcribing",
    attempts: 1,
    reason: "Transcription backend returned HTTP 500",
    retry_after: "2026-10-01T10:10:00.000Z",
    subtitle_path: null,
  });
  assert.deepEqual(warnings(), [`Subtitles of ${VID} failed: Transcription backend returned HTTP 500`]);

  for (const at of ["2026-10-01T10:10:00.000Z", "2026-10-01T11:10:00.000Z", "2026-10-01T17:10:00.000Z"]) {
    clock.now = new Date(at);
    await worker.drainSubtitles();
  }
  assert.deepEqual(row(store), {
    status: "failed",
    attempts: 4,
    reason: "Transcription backend returned HTTP 500",
    retry_after: null,
    subtitle_path: null,
  });
  assert.equal(store.getVideo(VID)!.failure_cause, "transcription_failed");
});

test("a Whisper failure after the media file was deleted says the file is missing", async (t) => {
  const { store, worker } = rig(t, { taskIds: [], info: {}, whisperFails: "Transcription backend returned HTTP 500" });
  fs.rmSync(`${STEM}.m4a`);

  await worker.drainSubtitles();

  assert.deepEqual(
    [row(store).status, row(store).attempts, store.getVideo(VID)!.failure_cause],
    ["transcribing", 1, "media_missing"],
  );
});

test("a transcript and a language already on disk from a run that crashed are not fetched again", async (t) => {
  const { worker } = rig(t, {
    taskIds: [ENG, CHT, JPN],
    info: { language: "en", subtitles: { en: [{}], "zh-Hant": [{}] } },
  });
  fs.writeFileSync(`${STEM}.en.srt`, CUE("kept"));
  fs.writeFileSync(`${STEM}.cht.srt`, CUE("kept too"));

  await worker.drainSubtitles();

  assert.deepEqual(captionRuns(), []);
  assert.deepEqual(filesOnDisk(), {
    "Short talk [iSn77jvjojA].cht.srt": CUE("kept too"),
    "Short talk [iSn77jvjojA].en.srt": CUE("kept"),
    "Short talk [iSn77jvjojA].eng.srt": CUE("kept"),
  });
  assert.deepEqual(jobs(), [[JPN, "Short talk [iSn77jvjojA].en.srt", "Short talk [iSn77jvjojA].jpn.srt", "pending"]]);
});

const liveWorker = (store: Store, clock: { now: Date }) =>
  new YoutubeWorker(store, {
    now: () => clock.now,
    announce: () => undefined,
    queue: { start: () => undefined, startHeld: () => undefined, running: () => false },
  });

test("the live Whisper path waits for a backend: the video keeps its attempts and looks again in two minutes", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  const worker = liveWorker(store, clock);

  await worker.drainSubtitles();

  assert.deepEqual(row(store), {
    status: "transcribing",
    attempts: 0,
    reason: "Transcription waits for a backend",
    retry_after: "2026-10-01T10:02:00.000Z",
    subtitle_path: null,
  });
  assert.equal(worker.whisperBacklog(), 0, "without a backend a transcribing video does not hold translation");
  assert.equal((await pipeline(store, worker)).transcription.waiting, 1);
});

function useBackend(t: { after: (fn: () => void) => void }, url: string): void {
  config.setSettings({ transcription_enabled: "1", transcription_backend_url: url });
  t.after(() => {
    config.setSettings({ transcription_enabled: "0", transcription_backend_url: "" });
    whisperWait.leave("youtube");
  });
}

async function closedPort(): Promise<string> {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  server.close();
  await once(server, "close");
  return `http://127.0.0.1:${port}`;
}

test("a backend that cannot be reached is a wait: the video keeps its attempts, looks again in two minutes, and says so once", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  const url = await closedPort();
  useBackend(t, url);
  const worker = liveWorker(store, clock);
  const historyBefore = transcriptionHistory.listRecent(50).length;

  await worker.drainSubtitles();

  assert.deepEqual(row(store), {
    status: "transcribing",
    attempts: 0,
    reason: "Transcription waits for the backend, which cannot be reached",
    retry_after: "2026-10-01T10:02:00.000Z",
    subtitle_path: null,
  });
  assert.deepEqual(warnings(), [
    `Subtitles of ${VID} wait for the transcription backend, which cannot be reached (refused: connect ECONNREFUSED ${new URL(url).host})`,
  ]);

  clock.now = new Date("2026-10-01T10:02:00.000Z");
  await worker.drainSubtitles();

  assert.equal(row(store).attempts, 0);
  assert.equal(row(store).retry_after, "2026-10-01T10:04:00.000Z");
  assert.equal(warnings().length, 1, "a video still waiting for the same reason is not logged again");
  assert.equal(
    transcriptionHistory.listRecent(50).length,
    historyBefore,
    "a run that never reached the backend leaves no failed attempt in the transcription history",
  );
});

/** What GET /api/youtube/pipeline answers for this store and worker. */
async function pipeline(store: Store, worker: InstanceType<typeof YoutubeWorker>) {
  const app = express();
  registerYoutubeRoutes(app, store, worker);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/youtube/pipeline`);
    return (await res.json()) as import("../../shared/youtube.js").YoutubePipeline;
  } finally {
    server.close();
  }
}

/** A backend that answers every request the way `reply` says, and lists what it was asked. */
async function answeringBackend(t: { after: (fn: () => void) => void }, reply: "proxy" | "token") {
  const requests: string[] = [];
  const server = http
    .createServer((req, res) => {
      req.resume();
      requests.push(`${req.method} ${req.url}`);
      if (reply === "proxy") {
        res.writeHead(502, { "Content-Type": "text/html" }).end("<html><body>502 Bad Gateway</body></html>");
      } else if (req.url?.startsWith("/health")) {
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end('{"status":"ok","authRequired":true,"tokenAccepted":false}');
      } else {
        const refused = { detail: { code: "unauthorized", message: "Invalid or missing whisper backend token" } };
        res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify(refused));
      }
    })
    .listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, requests };
}

for (const [reply, cause] of [
  ["proxy", "proxy"],
  ["token", "auth"],
] as const) {
  test(`a backend behind ${reply === "proxy" ? "a proxy that answers 502" : "a token it refuses"} is a wait with that cause shown, and later videos wait without asking`, async (t) => {
    const { store, clock } = rig(t, { taskIds: [], info: {} });
    const backend = await answeringBackend(t, reply);
    useBackend(t, backend.url);
    const worker = liveWorker(store, clock);

    await worker.drainSubtitles();

    assert.equal(row(store).status, "transcribing");
    assert.equal(row(store).attempts, 0);
    assert.deepEqual([whisperWait.status()?.cause, whisperWait.status()?.engines], [cause, ["youtube"]]);
    const asked = backend.requests.length;
    clock.now = new Date("2026-10-01T10:02:00.000Z");
    await worker.drainSubtitles();
    assert.equal(backend.requests.length, asked, "the shared wait asks the backend, not each video");
    assert.ok(!backend.requests.some((request) => request.startsWith("POST")), "no upload was sent");
  });
}

test("a backend that cannot be reached does not hold translation on a shared GPU, and the pipeline says not ready until it answers again", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  const url = await closedPort();
  useBackend(t, url);
  config.setSettings({ gpu_shared: "1" });
  const worker = liveWorker(store, clock);
  gate.setYoutubeBacklogSource(() => worker.whisperBacklog());
  t.after(() => {
    config.setSettings({ gpu_shared: "0" });
    gate.setYoutubeBacklogSource(() => 0);
  });

  await worker.drainSubtitles();

  assert.equal(row(store).status, "transcribing");
  assert.deepEqual(
    gate.currentTranslationGate(),
    { open: true },
    "translation does not wait for a backend that is away",
  );
  assert.deepEqual((await pipeline(store, worker)).transcription, { ready: false, unreachable: true, waiting: 1 });

  const backend = http
    .createServer((req, res) => {
      req.resume();
      res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ detail: "model crashed" }));
    })
    .listen(Number(new URL(url).port), "127.0.0.1");
  await once(backend, "listening");
  t.after(() => backend.close());
  await whisperWait.askNow();
  clock.now = new Date("2026-10-01T10:02:00.000Z");
  await worker.drainSubtitles();

  assert.equal(row(store).attempts, 1, "the backend was asked once the shared wait found it answering");
  assert.deepEqual((await pipeline(store, worker)).transcription, { ready: true, unreachable: false, waiting: 0 });
  assert.deepEqual(gate.currentTranslationGate(), { open: false, waitingFor: 1 });
});

test("a backend that takes the connection and never answers is a wait: no Whisper run starts and no attempt is counted", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  const sockets: net.Socket[] = [];
  const requests: string[] = [];
  let heard = () => {};
  const firstRequest = new Promise<void>((resolve) => {
    heard = resolve;
  });
  const silent = net
    .createServer((socket) => {
      sockets.push(socket);
      socket.on("data", (chunk) => {
        requests.push(String(chunk).split("\r\n")[0]!);
        heard();
      });
    })
    .listen(0, "127.0.0.1");
  await once(silent, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    silent.close();
  });
  useBackend(t, `http://127.0.0.1:${(silent.address() as net.AddressInfo).port}`);
  const worker = liveWorker(store, clock);
  const historyBefore = transcriptionHistory.listRecent(50).length;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const drained = worker.drainSubtitles().then(() => true);
  await firstRequest;
  const turn = () => new Promise<boolean>((resolve) => setImmediate(() => resolve(false)));
  while (!(await Promise.race([drained, turn()]))) t.mock.timers.tick(SHORT_REQUEST_TIMEOUT_MS);

  assert.deepEqual(row(store), {
    status: "transcribing",
    attempts: 0,
    reason: "Transcription waits for the backend, which cannot be reached",
    retry_after: "2026-10-01T10:02:00.000Z",
    subtitle_path: null,
  });
  assert.deepEqual(requests, ["GET /health HTTP/1.1"], "only the health check was sent");
  assert.equal(
    transcriptionHistory.listRecent(50).length,
    historyBefore,
    "no run started, so the transcription history has no failed row",
  );
});

test("a backend that starts its health answer and never finishes it is a wait: the check is cut off, its connection is closed, and no Whisper run starts", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  const realSetTimeout = setTimeout;
  const sockets: net.Socket[] = [];
  const requests: string[] = [];
  let sent = () => {};
  const bodyStarted = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const stalled = http
    .createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"ok":', sent);
    })
    .on("connection", (socket) => sockets.push(socket))
    .listen(0, "127.0.0.1");
  await once(stalled, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    stalled.close();
  });
  useBackend(t, `http://127.0.0.1:${(stalled.address() as net.AddressInfo).port}`);
  const worker = liveWorker(store, clock);
  const historyBefore = transcriptionHistory.listRecent(50).length;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const drained = worker.drainSubtitles().then(() => true);
  await bodyStarted;
  await new Promise((resolve) => realSetTimeout(resolve, 100));
  const turn = () => new Promise<boolean>((resolve) => setImmediate(() => resolve(false)));
  let done = false;
  for (let ticks = 0; ticks < 3 && !done; ticks += 1) {
    t.mock.timers.tick(SHORT_REQUEST_TIMEOUT_MS);
    for (let turns = 0; turns < 20 && !done; turns += 1) done = await Promise.race([drained, turn()]);
  }
  t.mock.timers.reset();

  assert.equal(done, true, "the subtitle pass ends once the health check runs out of time");
  assert.deepEqual(row(store), {
    status: "transcribing",
    attempts: 0,
    reason: "Transcription waits for the backend, which cannot be reached",
    retry_after: "2026-10-01T10:02:00.000Z",
    subtitle_path: null,
  });
  assert.deepEqual(requests, ["GET /health"], "only the health check was sent");
  const closed = await Promise.race([
    Promise.all(sockets.map((socket) => socket.destroyed || once(socket, "close"))).then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
  ]);
  assert.equal(closed, true, "the stalled connection is closed, not left open");
  assert.equal(
    transcriptionHistory.listRecent(50).length,
    historyBefore,
    "no run started, so the transcription history has no failed row",
  );
});

/** A backend whose health check passes and whose runs answer the way `state.run` says. */
async function backendThatFailsRuns(t: { after: (fn: () => void) => void }) {
  const state = { run: "gateway" as "gateway" | "drop" | "ok", runs: 0 };
  const server = http
    .createServer(async (req, res) => {
      for await (const _ of req);
      if (req.url?.startsWith("/health")) {
        res.writeHead(200, { "Content-Type": "application/json" }).end('{"status":"ok","authRequired":false}');
        return;
      }
      state.runs += 1;
      if (state.run === "gateway") {
        res.writeHead(504, { "Content-Type": "text/html" }).end("<html><body>504 Gateway Time-out</body></html>");
        return;
      }
      if (state.run === "drop") {
        res.socket?.destroy();
        return;
      }
      const result = { type: "result", ok: true, content: CUE("Hello"), segments: 1, language: "en" };
      res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(`${JSON.stringify(result)}\n`);
    })
    .listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { state, url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
}

/** Lets the shared wait ask the backend now, then comes round to the video two minutes later. */
async function comeRoundAgain(worker: InstanceType<typeof YoutubeWorker>, clock: { now: Date }) {
  await whisperWait.askNow();
  await worker.drainSubtitles();
  clock.now = new Date(clock.now.getTime() + 2 * 60_000);
  await worker.drainSubtitles();
}

test("a run that a proxy cuts off after the health check passed waits without spending an attempt, and the third such loss fails the video", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  const { state: backend, url } = await backendThatFailsRuns(t);
  useBackend(t, url);
  const worker = liveWorker(store, clock);

  await worker.drainSubtitles();
  assert.deepEqual([row(store).status, row(store).attempts], ["transcribing", 0]);
  assert.deepEqual([whisperWait.status()?.cause, whisperWait.status()?.engines], ["proxy", ["youtube"]]);

  await comeRoundAgain(worker, clock);
  assert.deepEqual([row(store).status, row(store).attempts, backend.runs], ["transcribing", 0, 2]);

  await comeRoundAgain(worker, clock);
  assert.equal(backend.runs, 3);
  assert.equal(row(store).status, "failed");
  assert.match(row(store).reason ?? "", /went away 3 times/);
  assert.match(row(store).reason ?? "", /HTTP 504/);
  assert.equal(store.getVideo(VID)!.failure_cause, "backend_lost");

  await comeRoundAgain(worker, clock);
  assert.equal(backend.runs, 3, "a failed video is not run again");
});

test("a connection that breaks mid-run joins the shared wait without spending an attempt, and the video runs once the backend is back", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  const { state: backend, url } = await backendThatFailsRuns(t);
  useBackend(t, url);
  backend.run = "drop";
  const worker = liveWorker(store, clock);

  await worker.drainSubtitles();
  assert.deepEqual([row(store).status, row(store).attempts], ["transcribing", 0]);
  assert.deepEqual([whisperWait.status()?.cause, whisperWait.status()?.engines], ["lost", ["youtube"]]);

  backend.run = "ok";
  await comeRoundAgain(worker, clock);
  assert.equal(whisperWait.isWaiting(), false);
  assert.notEqual(row(store).status, "transcribing");
  assert.ok(row(store).subtitle_path, "the transcript was written");
  assert.equal(backend.runs, 2);
});

const CAPTIONS_FAIL = {
  FAKE_YTDLP_FAIL_WHEN_ARG: "--skip-download",
  FAKE_YTDLP_STDERR: "ERROR: [youtube] iSn77jvjojA: Unable to download video subtitles\n",
  FAKE_YTDLP_EXIT: "1",
};

test("a video set aside for an hour while the backend was away runs as soon as the backend answers again", async (t) => {
  const { store, clock } = rig(t, {
    taskIds: [],
    info: { language: "en", subtitles: { en: [{}] } },
    fake: CAPTIONS_FAIL,
  });
  const { state: backend, url } = await backendThatFailsRuns(t);
  useBackend(t, url);
  backend.run = "drop";
  const worker = liveWorker(store, clock);

  await worker.drainSubtitles();
  assert.equal(row(store).retry_after, "2026-10-01T11:00:00.000Z");

  backend.run = "ok";
  clock.now = new Date("2026-10-01T10:00:30.000Z");
  await whisperWait.askNow();
  await worker.drainSubtitles();

  assert.ok(row(store).subtitle_path, "the transcript was written without waiting out the hour");
  assert.equal(backend.runs, 2);
});

test("the backend answering again keeps a YouTube cooldown and deadlines that were not about the backend", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  const { state: backend, url } = await backendThatFailsRuns(t);
  useBackend(t, url);
  backend.run = "drop";
  const worker = liveWorker(store, clock);
  const other = "uXspbC2srEQ";
  store.applyListing(
    PL,
    [
      {
        videoId: other,
        title: "Other",
        channel: "AI",
        durationS: 60,
        publishedAt: "2026-09-30",
        position: 2,
        initial: { status: "queued" },
      },
    ],
    { complete: false, now: T0 },
  );
  store.setStatus(other, "downloading", { now: T0 });
  const later = "2026-10-01T10:30:00.000Z";
  const translationWait = "Transcription waits for the translation batch to finish";
  store.setStatus(other, "transcribing", {
    now: T0,
    mediaPath: "YouTube/AI/Other.m4a",
    reason: translationWait,
    retryAfter: later,
  });

  await worker.drainSubtitles();
  const cooldown = store.startCooldown("rate_limited", clock.now);
  store.setStatus(VID, "transcribing", { now: T0, reason: row(store).reason ?? undefined, retryAfter: cooldown.until });

  backend.run = "ok";
  await whisperWait.askNow();
  await worker.drainSubtitles();

  assert.equal(row(store).retry_after, cooldown.until, "a cooldown still holds the video");
  assert.equal(store.getVideo(other)!.retry_after, later, "a wait that was not for the backend keeps its deadline");
  assert.equal(backend.runs, 1);
});

test("a backend that answers with an error still counts an attempt and backs off", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  const server = http
    .createServer((req, res) => {
      req.resume();
      res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ detail: "model crashed" }));
    })
    .listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  useBackend(t, `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
  const worker = liveWorker(store, clock);

  await worker.drainSubtitles();

  const { reason, ...rest } = row(store);
  assert.deepEqual(rest, {
    status: "transcribing",
    attempts: 1,
    retry_after: "2026-10-01T10:10:00.000Z",
    subtitle_path: null,
  });
  assert.match(reason ?? "", /model crashed/);
  assert.deepEqual(warnings(), [`Subtitles of ${VID} failed: ${reason}`]);
});

test("a video with no speech is skipped at once with that reason, after a single Whisper run", async (t) => {
  const { store, clock } = rig(t, { taskIds: [], info: {} });
  let whisperRuns = 0;
  const server = http
    .createServer((req, res) => {
      req.resume();
      const transcribe = req.url === "/transcribe/upload/stream";
      if (transcribe) whisperRuns += 1;
      const body = transcribe ? { type: "result", ok: true, language: "en", segments: 0 } : { ok: true };
      res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(`${JSON.stringify(body)}\n`);
    })
    .listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  useBackend(t, `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
  const worker = liveWorker(store, clock);

  await worker.drainSubtitles();

  assert.deepEqual(row(store), {
    status: "skipped",
    attempts: 0,
    reason: "No speech found",
    retry_after: null,
    subtitle_path: null,
  });
  assert.equal(store.getVideo(VID)!.skip_kind, "no_speech");
  assert.deepEqual(warnings(), []);
  assert.deepEqual(infos().slice(-1), [`Skipped ${VID}: No speech found`]);

  clock.now = new Date("2026-10-01T18:00:00.000Z");
  await worker.drainSubtitles();

  assert.equal(whisperRuns, 1, "Whisper is not asked again");
});

test("a video waiting for Whisper does not hold back another video that has creator captions", async (t) => {
  const { store, clock } = rig(t, { taskIds: [ENG], info: {} });
  const other = "uXspbC2srEQ";
  const otherStem = path.join(DEST, `Captioned [${other}]`);
  // VID sorts first, so the video that cannot go is taken first.
  fs.writeFileSync(`${otherStem}.m4a`, "media");
  fs.writeFileSync(`${otherStem}.info.json`, JSON.stringify({ id: other, language: "en", subtitles: { en: [{}] } }));
  store.applyListing(
    PL,
    [
      {
        videoId: other,
        title: "Captioned",
        channel: "AI",
        durationS: 60,
        publishedAt: "2026-09-30",
        position: 2,
        initial: { status: "queued" },
      },
    ],
    { complete: false, now: T0 },
  );
  store.setStatus(other, "downloading", { now: T0 });
  store.setStatus(other, "transcribing", { now: T0, mediaPath: `YouTube/AI/Captioned [${other}].m4a` });
  const worker = liveWorker(store, clock);

  await worker.drainSubtitles();

  assert.equal(row(store).status, "transcribing");
  assert.equal(store.getVideo(other)!.status, "done");
});

test("a caption fetch that keeps failing while Whisper waits asks YouTube again only after an hour", async (t) => {
  const { store, clock } = rig(t, {
    taskIds: [],
    info: { language: "en", subtitles: { en: [{}] } },
    fake: {
      FAKE_YTDLP_FAIL_WHEN_ARG: "--skip-download",
      FAKE_YTDLP_STDERR: "ERROR: [youtube] iSn77jvjojA: Unable to download video subtitles\n",
      FAKE_YTDLP_EXIT: "1",
    },
  });
  const worker = liveWorker(store, clock);

  await worker.drainSubtitles();
  assert.deepEqual(row(store), {
    status: "transcribing",
    attempts: 0,
    reason: "Transcription waits for a backend",
    retry_after: "2026-10-01T11:00:00.000Z",
    subtitle_path: null,
  });
  for (const at of ["2026-10-01T10:00:30.000Z", "2026-10-01T10:30:00.000Z"]) {
    clock.now = new Date(at);
    await worker.drainSubtitles();
  }
  assert.deepEqual(captionRuns(), ["^en$"]);
  clock.now = new Date("2026-10-01T11:00:00.000Z");
  await worker.drainSubtitles();
  assert.deepEqual(captionRuns(), ["^en$", "^en$"]);
});

test("an unmounted notes folder keeps the video translating with the reason, and the next pass finishes it", async (t) => {
  const missing = path.join(root, "not-mounted");
  const { store, worker } = rig(t, { taskIds: [JPN], info: {}, detected: "ja", notesRoot: missing });

  await worker.drainSubtitles();
  assert.deepEqual(
    [store.getVideo(VID)!.status, store.getVideo(VID)!.reason],
    ["translating", `Notes folder ${missing} is not mounted`],
  );
  await worker.finishTranslated();
  assert.deepEqual(
    warnings(),
    [`Note of ${VID} is not written yet: Notes folder ${missing} is not mounted`],
    "the same reason on the next pass is not logged again",
  );

  fs.mkdirSync(missing);
  await worker.finishTranslated();
  assert.equal(store.getVideo(VID)!.status, "done");
});

test("a translating video whose subtitle files were deleted fails with the reason instead of waiting forever", async (t) => {
  const { store, worker, events } = rig(t, { taskIds: [JPN], info: { language: "en", subtitles: { en: [{}] } } });
  await worker.drainSubtitles();
  assert.equal(store.getVideo(VID)!.status, "translating");

  for (const name of Object.keys(filesOnDisk())) fs.rmSync(path.join(DEST, name));
  db.updateJob(db.getJobs()[0].id, { status: "done" });
  await worker.finishTranslated();

  const reason = `No subtitle found beside YouTube/AI/Short talk [${VID}].m4a`;
  assert.deepEqual([store.getVideo(VID)!.status, store.getVideo(VID)!.reason], ["failed", reason]);
  assert.equal(store.getVideo(VID)!.failure_cause, "no_transcript");
  assert.deepEqual(warnings(), [`Note of ${VID} failed: ${reason}`]);
  assert.deepEqual(events.map(([name, data]) => [name, data.status]).at(-1), ["youtube:video", "failed"]);
});

test("retrying a video that lost its subtitle files translates it again, and the note has the translation", async (t) => {
  const { store, worker, queueStarts } = rig(t, { taskIds: [JPN], info: { language: "en", subtitles: { en: [{}] } } });
  await worker.drainSubtitles();
  fs.writeFileSync(`${STEM}.jpn.srt`, CUE("japanese"));
  db.updateJob(db.getJobs()[0].id, { status: "done" });
  for (const name of Object.keys(filesOnDisk())) fs.rmSync(path.join(DEST, name));
  await worker.finishTranslated();
  assert.equal(store.getVideo(VID)!.status, "failed");

  store.applyUserAction(VID, "retry", "2026-10-01T10:05:00.000Z");
  await worker.drain();
  await worker.drainSubtitles();
  await worker.finishTranslated();

  assert.deepEqual(jobs(), [[JPN, `Short talk [${VID}].eng.srt`, `Short talk [${VID}].jpn.srt`, "pending"]]);
  assert.deepEqual(queueStarts, ["start", "start"]);
  assert.equal(store.getVideo(VID)!.status, "translating");

  fs.writeFileSync(`${STEM}.jpn.srt`, CUE("japanese"));
  db.updateJob(db.getJobs()[0].id, { status: "done" });
  await worker.finishTranslated();

  const video = store.getVideo(VID)!;
  assert.equal(video.status, "done");
  assert.match(fs.readFileSync(video.note_path!, "utf8"), /japanese/);
});

const LLM_DOWN = "Connection unavailable after 5 attempts";
const NOTE = path.join(NOTES, "AI", `Short talk (${VID}).md`);

test("a translation that ends in error fails the video with the job's error, and the note keeps the transcript", async (t) => {
  const { store, worker, events } = rig(t, { taskIds: [JPN], info: { language: "en", subtitles: { en: [{}] } } });
  fs.rmSync(NOTE, { force: true });
  await worker.drainSubtitles();
  db.updateJob(db.getJobs()[0].id, { status: "error", error: LLM_DOWN });
  await worker.finishTranslated();

  const reason = `Translation to Japanese failed: ${LLM_DOWN}`;
  assert.deepEqual([store.getVideo(VID)!.status, store.getVideo(VID)!.reason], ["failed", reason]);
  assert.equal(store.getVideo(VID)!.failure_cause, "translation_failed");
  assert.match(fs.readFileSync(NOTE, "utf8"), /caption en/);
  assert.deepEqual(warnings(), [`Video ${VID} failed: ${reason}`]);
  assert.deepEqual(
    infos().filter((line) => line.includes("are finished")),
    [],
  );
  assert.deepEqual(events.map(([name, data]) => [name, data.status]).at(-1), ["youtube:video", "failed"]);
});

test("one failed translation among several fails the video and flags only that route in its plan", async (t) => {
  const { store, worker } = rig(t, { taskIds: [CHT, JPN], info: { language: "en", subtitles: { en: [{}] } } });
  await worker.drainSubtitles();
  const jobOf = (taskId: number) => db.getJobs().find((job) => job.task_id === taskId)!.id;
  fs.writeFileSync(`${STEM}.cht.srt`, CUE("chinese"));
  db.updateJob(jobOf(CHT), { status: "done" });
  db.updateJob(jobOf(JPN), { status: "error", error: LLM_DOWN });
  await worker.finishTranslated();

  const video = store.getVideo(VID)!;
  assert.deepEqual([video.status, video.reason], ["failed", `Translation to Japanese failed: ${LLM_DOWN}`]);
  assert.deepEqual(plan(store).routes, [
    { taskId: CHT, kind: "translate" },
    { taskId: JPN, kind: "translate", failed: true },
  ]);
  assert.match(fs.readFileSync(NOTE, "utf8"), /chinese/);
});

test("retrying a video whose translation ended in error translates it again, and the note has the translation", async (t) => {
  const { store, worker, queueStarts } = rig(t, { taskIds: [JPN], info: { language: "en", subtitles: { en: [{}] } } });
  await worker.drainSubtitles();
  db.updateJob(db.getJobs()[0].id, { status: "error", error: LLM_DOWN });
  await worker.finishTranslated();
  assert.equal(store.getVideo(VID)!.status, "failed");

  store.applyUserAction(VID, "retry", "2026-10-01T10:05:00.000Z");
  await worker.drain();
  await worker.drainSubtitles();
  await worker.finishTranslated();

  assert.deepEqual(jobs(), [[JPN, `Short talk [${VID}].eng.srt`, `Short talk [${VID}].jpn.srt`, "pending"]]);
  assert.deepEqual(queueStarts, ["start", "start"]);
  assert.equal(store.getVideo(VID)!.status, "translating");

  fs.writeFileSync(`${STEM}.jpn.srt`, CUE("japanese"));
  db.updateJob(db.getJobs()[0].id, { status: "done" });
  await worker.finishTranslated();

  const video = store.getVideo(VID)!;
  assert.deepEqual([video.status, video.reason], ["done", null]);
  assert.match(fs.readFileSync(video.note_path!, "utf8"), /japanese/);
});

test("a translation whose job ended in error but whose subtitle is on disk does not fail the video", async (t) => {
  const { store, worker } = rig(t, { taskIds: [JPN], info: { language: "en", subtitles: { en: [{}] } } });
  await worker.drainSubtitles();
  db.updateJob(db.getJobs()[0].id, { status: "error", error: LLM_DOWN });
  fs.writeFileSync(`${STEM}.jpn.srt`, CUE("japanese from elsewhere"));
  await worker.finishTranslated();

  const video = store.getVideo(VID)!;
  assert.equal(video.status, "done");
  assert.match(fs.readFileSync(video.note_path!, "utf8"), /japanese from elsewhere/);
});

const patternTask = (target_lang: string, lang_code: string) =>
  Number(
    config.createTask({
      source_lang: "Automatic",
      target_lang,
      output_pattern: "{{name}}.{{lang_code}}.srt",
      lang_code,
    }).lastInsertRowid,
  );

test("a translation whose job ended in error but whose subtitle is on disk in an older spelling does not fail the video", async (t) => {
  const korean = patternTask("Korean", "kor");
  t.after(() => config.deleteTask(korean));
  const { store, worker } = rig(t, { taskIds: [korean], info: { language: "en", subtitles: { en: [{}] } } });
  await worker.drainSubtitles();
  db.updateJob(db.getJobs()[0].id, { status: "error", error: LLM_DOWN });
  fs.writeFileSync(`${STEM}.ko.srt`, CUE("korean in the older spelling"));
  await worker.finishTranslated();

  const video = store.getVideo(VID)!;
  assert.deepEqual([video.status, video.reason], ["done", null]);
  assert.match(fs.readFileSync(video.note_path!, "utf8"), /korean in the older spelling/);
});

test("a translation that ended in error for a task deleted since does not fail the video", async (t) => {
  const korean = patternTask("Korean", "kor");
  const { store, worker } = rig(t, { taskIds: [korean], info: { language: "en", subtitles: { en: [{}] } } });
  await worker.drainSubtitles();
  db.updateJob(db.getJobs()[0].id, { status: "error", error: `Translation task #${korean} no longer exists` });
  config.deleteTask(korean);
  await worker.finishTranslated();

  const video = store.getVideo(VID)!;
  assert.deepEqual([video.status, video.reason], ["done", null]);
});

// A done video with no translation on disk: its subtitle was deleted after the job finished, or,
// before a translation in error failed its video, an LLM outage finished it without one.
for (const jobEnd of ["done", "error"] as const) {
  test(`Run again on a done video whose translation job ended ${jobEnd} and left no subtitle translates it, rewrites the note and downloads nothing`, async (t) => {
    const { store, worker, queueStarts, whisper } = rig(t, {
      taskIds: [JPN],
      info: { language: "en", subtitles: { en: [{}] } },
    });
    await worker.drainSubtitles();
    const [job] = db.getJobs();
    db.updateJob(job.id, { status: "done" });
    await worker.finishTranslated();
    db.updateJob(job.id, { status: jobEnd, error: jobEnd === "error" ? LLM_DOWN : null });
    const before = store.getVideo(VID)!;
    assert.equal(before.status, "done");
    assert.doesNotMatch(fs.readFileSync(NOTE, "utf8"), /japanese/);
    fs.rmSync(ARGV, { force: true });

    store.applyUserAction(VID, "rerun", "2026-10-01T10:05:00.000Z");
    await worker.drain();
    await worker.drainSubtitles();

    assert.deepEqual(jobs(), [[JPN, `Short talk [${VID}].eng.srt`, `Short talk [${VID}].jpn.srt`, "pending"]]);
    assert.deepEqual(queueStarts, ["start", "start"]);
    assert.equal(store.getVideo(VID)!.status, "translating");

    fs.writeFileSync(`${STEM}.jpn.srt`, CUE("japanese"));
    db.updateJob(job.id, { status: "done" });
    await worker.finishTranslated();

    const video = store.getVideo(VID)!;
    assert.deepEqual([video.status, video.reason, video.media_path], ["done", null, before.media_path]);
    assert.match(fs.readFileSync(NOTE, "utf8"), /japanese/);
    assert.deepEqual(ytdlpRuns(), [], "the media and the transcript are reused, so YouTube is asked for nothing");
    assert.deepEqual(whisper, []);
  });
}

test("Run again on a done video with every subtitle on disk rewrites its note and queues no translation", async (t) => {
  const { store, worker, events, queueStarts } = rig(t, {
    taskIds: [JPN],
    info: { language: "en", subtitles: { en: [{}] } },
  });
  await worker.drainSubtitles();
  fs.writeFileSync(`${STEM}.jpn.srt`, CUE("japanese"));
  db.updateJob(db.getJobs()[0].id, { status: "done" });
  await worker.finishTranslated();
  assert.equal(store.getVideo(VID)!.status, "done");
  fs.writeFileSync(NOTE, "edited in Obsidian");
  fs.rmSync(ARGV, { force: true });
  const seen = events.length;

  store.applyUserAction(VID, "rerun", "2026-10-01T10:05:00.000Z");
  await worker.drain();
  await worker.drainSubtitles();

  assert.equal(store.getVideo(VID)!.status, "done");
  assert.match(fs.readFileSync(NOTE, "utf8"), /japanese/);
  assert.deepEqual(jobs(), [[JPN, `Short talk [${VID}].eng.srt`, `Short talk [${VID}].jpn.srt`, "done"]]);
  assert.deepEqual(queueStarts, ["start"]);
  assert.deepEqual(ytdlpRuns(), []);
  assert.deepEqual(
    events.slice(seen).map(([name, data]) => [name, data.status ?? data.notePath]),
    [
      ["youtube:video", "transcribing"],
      ["youtube:video", "translating"],
      ["youtube:note", `AI/Short talk (${VID}).md`],
      ["youtube:video", "done"],
    ],
  );
});

test("Run again after the playlist moved to another folder reuses the media where it is and downloads nothing", async (t) => {
  const { store, worker } = rig(t, { taskIds: [JPN], info: { language: "en", subtitles: { en: [{}] } } });
  await worker.drainSubtitles();
  fs.writeFileSync(`${STEM}.jpn.srt`, CUE("japanese"));
  db.updateJob(db.getJobs()[0].id, { status: "done" });
  await worker.finishTranslated();
  const before = store.getVideo(VID)!;
  assert.equal(before.status, "done");
  const [playlist] = (await import("./playlists.js")).readPlaylists();
  savePlaylist({ ...playlist, folder: "Moved" });
  fs.rmSync(ARGV, { force: true });

  store.applyUserAction(VID, "rerun", "2026-10-01T10:05:00.000Z");
  await worker.drain();
  await worker.drainSubtitles();

  const video = store.getVideo(VID)!;
  assert.deepEqual([video.status, video.media_path], ["done", before.media_path]);
  assert.deepEqual(ytdlpRuns(), [], "the media on disk is reused, so YouTube is asked for nothing");
});

/** What GET /api/youtube/playlists/:id/videos answers for the rig's video. */
async function listedVideo(store: Store, worker: InstanceType<typeof YoutubeWorker>) {
  const app = express();
  registerYoutubeRoutes(app, store, worker);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as net.AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/youtube/playlists/${PL}/videos`);
    const { videos } = (await res.json()) as { videos: import("../../shared/youtube.js").YoutubeVideo[] };
    return videos.find((video) => video.video_id === VID)!;
  } finally {
    server.close();
  }
}

/** The rig's video, done with its Japanese translation on disk and its job finished. */
async function doneWithJapanese(t: { after: (fn: () => void) => void }) {
  const rigged = rig(t, { taskIds: [JPN], info: { language: "en", subtitles: { en: [{}] } } });
  await rigged.worker.drainSubtitles();
  fs.writeFileSync(`${STEM}.jpn.srt`, CUE("japanese"));
  db.updateJob(db.getJobs()[0].id, { status: "done" });
  await rigged.worker.finishTranslated();
  assert.equal(rigged.store.getVideo(VID)!.status, "done");
  return rigged;
}

test("a done video with its media and every translation on disk lists nothing missing", async (t) => {
  const { store, worker } = await doneWithJapanese(t);

  const video = await listedVideo(store, worker);

  assert.equal(video.status, "done");
  assert.equal(video.missing, undefined);
});

test("a deleted translation job that never wrote its subtitle does not count as translated: the done video lists it missing, and Run again translates it", async (t) => {
  const { store, worker, queueStarts } = rig(t, {
    taskIds: [JPN],
    info: { language: "en", subtitles: { en: [{}] } },
  });
  await worker.drainSubtitles();
  db.default.prepare("DELETE FROM jobs").run();
  await worker.finishTranslated();
  assert.equal(store.getVideo(VID)!.status, "done");

  const listed = await listedVideo(store, worker);
  assert.deepEqual(listed.missing, { media: false, translations: [JPN] });

  store.applyUserAction(VID, "rerun", "2026-10-01T10:05:00.000Z");
  await worker.drain();
  await worker.drainSubtitles();

  assert.deepEqual(jobs(), [[JPN, `Short talk [${VID}].eng.srt`, `Short talk [${VID}].jpn.srt`, "pending"]]);
  assert.equal(queueStarts.length, 2);
  assert.equal(store.getVideo(VID)!.status, "translating");
});

test("a translation whose job was deleted after it wrote the subtitle still counts as translated", async (t) => {
  const { store, worker } = await doneWithJapanese(t);
  db.default.prepare("DELETE FROM jobs").run();

  assert.equal((await listedVideo(store, worker)).missing, undefined);
});

test("a done video whose media file is gone lists its media missing, and Run again downloads it again", async (t) => {
  const { store, worker } = await doneWithJapanese(t);
  fs.rmSync(`${STEM}.m4a`);
  fs.rmSync(ARGV, { force: true });

  assert.deepEqual((await listedVideo(store, worker)).missing, { media: true, translations: [] });

  store.applyUserAction(VID, "rerun", "2026-10-01T10:05:00.000Z");
  await worker.drain();

  const downloads = ytdlpRuns().filter((args) => !args.includes("--skip-download"));
  assert.equal(downloads.length, 1, "the media is downloaded again");
  const video = store.getVideo(VID)!;
  assert.ok(fs.existsSync(path.join(root, "media", video.media_path!)), "the new download is on disk");
});

test("the YouTube status names each followed playlist's download folder that is not on a mounted volume", async (t) => {
  const { store, worker } = rig(t, { taskIds: [], info: {} });
  const mountinfo = path.join(root, "mountinfo");
  process.env.SUBSMELT_MOUNTINFO = mountinfo;
  t.after(() => delete process.env.SUBSMELT_MOUNTINFO);
  const status = async () => {
    const app = express();
    registerYoutubeRoutes(app, store, worker);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const port = (server.address() as net.AddressInfo).port;
      return (await (await fetch(`http://127.0.0.1:${port}/api/youtube/status`)).json()) as {
        unmountedDownloadFolders: string[];
      };
    } finally {
      server.close();
    }
  };

  fs.writeFileSync(mountinfo, "1361 1199 0:330 / / rw,relatime - overlay overlay rw\n");
  assert.deepEqual((await status()).unmountedDownloadFolders, ["YouTube/AI"]);

  fs.appendFileSync(mountinfo, `1380 1361 253:1 /x ${path.join(root, "media", "YouTube")} rw - ext4 /dev/sda rw\n`);
  assert.deepEqual((await status()).unmountedDownloadFolders, []);
});

test("a translation whose job was skipped for an existing subtitle that is gone since is not translated, and Run again translates it", async (t) => {
  const { store, worker } = await doneWithJapanese(t);
  db.updateJob(db.getJobs()[0].id, { status: "skipped" });
  fs.rmSync(`${STEM}.jpn.srt`);

  assert.deepEqual((await listedVideo(store, worker)).missing, { media: false, translations: [JPN] });

  store.applyUserAction(VID, "rerun", "2026-10-01T10:05:00.000Z");
  await worker.drain();
  await worker.drainSubtitles();

  assert.deepEqual(jobs(), [[JPN, `Short talk [${VID}].eng.srt`, `Short talk [${VID}].jpn.srt`, "pending"]]);
});

test("a deleted transcript is visible even if the translation survived, and rerun restores only the transcript", async (t) => {
  const { store, worker } = await doneWithJapanese(t);
  fs.rmSync(`${STEM}.eng.srt`);
  const missing = (await listedVideo(store, worker)).missing;
  assert.deepEqual(missing, { media: false, subtitles: true, translations: [] });
  store.applyUserAction(VID, "rerun", "2026-10-01T10:05:00.000Z");
  await worker.drain();
  await worker.drainSubtitles();
  assert.equal(fs.readFileSync(`${STEM}.eng.srt`, "utf8"), CUE("caption en"));
  assert.equal(fs.readFileSync(`${STEM}.jpn.srt`, "utf8"), CUE("japanese"));
  assert.equal((await listedVideo(store, worker)).missing, undefined);
});

test("a missing creator caption is identified separately from translated languages", async (t) => {
  const { store, worker } = rig(t, {
    taskIds: [CHT],
    info: { language: "en", subtitles: { en: [{}], "zh-Hant": [{}] } },
  });
  await worker.drainSubtitles();
  assert.equal((await listedVideo(store, worker)).missing, undefined);
  fs.rmSync(`${STEM}.cht.srt`);
  assert.deepEqual((await listedVideo(store, worker)).missing, { media: false, subtitles: true, translations: [] });
});

test("an auto-detected language never moves a new transcript over an existing subtitle", async (t) => {
  const { worker } = rig(t, { taskIds: [], info: {}, detected: "en" });
  fs.writeFileSync(`${STEM}.eng.srt`, CUE("manual"));
  await worker.drainSubtitles();
  assert.equal(fs.readFileSync(`${STEM}.eng.srt`, "utf8"), CUE("manual"));
  assert.equal(fs.readFileSync(`${STEM}.srt`, "utf8"), CUE("whisper"));
});

test("a video download with no target languages saves the creator SRT beside the MP4", async (t) => {
  const { store, worker, whisper } = rig(t, {
    taskIds: [],
    downloadVideo: true,
    captions: "creator_source",
    info: { title: "Lesson", subtitles: { ja: [{}] }, automatic_captions: { en: [{}] } },
  });
  await worker.drain();
  await worker.drainSubtitles();
  assert.deepEqual(fs.readdirSync(DEST).sort(), ["Lesson.info.json", "Lesson.jpn.srt", "Lesson.mp4"]);
  assert.equal(fs.readFileSync(path.join(DEST, "Lesson.jpn.srt"), "utf8"), CUE("caption ja"));
  assert.deepEqual(captionRuns(), ["^ja$"]);
  assert.deepEqual(whisper, []);
  assert.deepEqual(jobs(), []);
  assert.equal(store.getVideo(VID)!.transcript_source, "youtube_captions");
  assert.equal(row(store).status, "done");
});

test("creator source uses one original regional track for every task and reuses it on rerun", async (t) => {
  const { store, worker, whisper } = rig(t, {
    taskIds: [ENG, CHT, JPN],
    captions: "creator_source",
    info: { language: "en", subtitles: { "zh-Hant": [{}], "en-US": [{}], ja: [{}] } },
  });
  await worker.drainSubtitles();
  assert.deepEqual(captionRuns(), ["^en-US$"]);
  assert.deepEqual(whisper, []);
  assert.deepEqual(
    jobs()
      .map(([task, source]) => [task, source])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
    [
      [CHT, "Short talk [iSn77jvjojA].eng.srt"],
      [JPN, "Short talk [iSn77jvjojA].eng.srt"],
    ],
  );
  for (const job of db.getJobs()) {
    fs.writeFileSync(job.output_path, CUE("translated"));
    db.updateJob(job.id, { status: "done" });
  }
  await worker.finishTranslated();
  store.applyUserAction(VID, "rerun", T0);
  await worker.drain();
  await worker.drainSubtitles();
  assert.deepEqual(captionRuns(), ["^en-US$"]);
  assert.equal(jobs().length, 2);
  assert.equal(row(store).status, "done");
});

for (const language of [null, "de"]) {
  test(`creator source keeps the actual caption language when spoken is ${language}`, async (t) => {
    const { store, worker, whisper } = rig(t, {
      taskIds: [ENG],
      captions: "creator_source",
      info: {
        language,
        subtitles: { live_chat: [{}], "../en": [{}], "a.en": [{}], fr: [{}] },
        automatic_captions: { de: [{}] },
      },
    });
    await worker.drainSubtitles();
    assert.deepEqual(captionRuns(), ["^fr$"]);
    assert.deepEqual(whisper, []);
    assert.equal(plan(store).spoken, "fr");
  });
}

test("creator source tries another manual track when the first is unavailable", async (t) => {
  const { store, worker, whisper } = rig(t, {
    taskIds: [ENG],
    captions: "creator_source",
    info: { language: "en", subtitles: { en: [{}], fr: [{}] } },
    fake: { FAKE_YTDLP_NO_SUBS: "en" },
  });
  await worker.drainSubtitles();
  assert.deepEqual(captionRuns(), ["^en$", "^fr$"]);
  assert.deepEqual(whisper, []);
  assert.equal(plan(store).spoken, "fr");
  assert.match(store.getVideo(VID)!.subtitle_path!, /\.fra\.srt$/);
  for (const job of db.getJobs()) {
    fs.writeFileSync(job.output_path, CUE("translated"));
    db.updateJob(job.id, { status: "done" });
  }
  await worker.finishTranslated();
  store.applyUserAction(VID, "rerun", T0);
  await worker.drain();
  await worker.drainSubtitles();
  assert.deepEqual(captionRuns(), ["^en$", "^fr$"]);
  assert.equal(plan(store).spoken, "fr");
  assert.equal(row(store).status, "done");
  assert.match(fs.readFileSync(store.getVideo(VID)!.note_path!, "utf8"), /^language: fr$/m);

  fs.rmSync(`${STEM}.fra.srt`);
  store.applyUserAction(VID, "rerun", T0);
  await worker.drain();
  await worker.drainSubtitles();
  assert.deepEqual(captionRuns(), ["^en$", "^fr$", "^fr$"]);
  assert.equal(fs.readFileSync(`${STEM}.fra.srt`, "utf8"), CUE("caption fr"));
  assert.equal(fs.readFileSync(`${STEM}.eng.srt`, "utf8"), CUE("translated"));
});

test("creator source retries caption errors up to the usual limit without starting Whisper", async (t) => {
  const { store, worker, whisper, clock } = rig(t, {
    taskIds: [ENG],
    captions: "creator_source",
    info: { language: "en", subtitles: { en: [{}] } },
    fake: {
      FAKE_YTDLP_EXIT: "1",
      FAKE_YTDLP_STDERR: "ERROR: HTTP Error 503: unavailable",
      FAKE_YTDLP_FAIL_WHEN_ARG: "--skip-download",
    },
  });
  await worker.drainSubtitles();
  assert.deepEqual(whisper, []);
  assert.equal(row(store).status, "transcribing");
  assert.equal(row(store).attempts, 1);
  assert.equal((await pipeline(store, worker)).transcription.waiting, 0);
  useBackend(t, "http://localhost:1");
  assert.equal(worker.whisperBacklog(), 0, "a caption retry does not hold the GPU");
  for (let i = 0; i < 3; i++) {
    clock.now = new Date(row(store).retry_after!);
    await worker.drainSubtitles();
  }
  assert.equal(row(store).status, "failed");
  assert.deepEqual(whisper, []);
});

for (const content of [
  "",
  CUE("<i>&nbsp;</i>"),
  "<html>Access denied</html>",
  "1\n00:00:02,000 --> 00:00:01,000\ninvalid\n",
]) {
  test(`unusable creator subtitle ${JSON.stringify(content)} permits Whisper fallback`, async (t) => {
    const { worker, whisper } = rig(t, {
      taskIds: [ENG],
      captions: "creator_source",
      info: { language: "en", subtitles: { en: [{}] } },
      fake: { FAKE_YTDLP_SUB_CONTENT: content },
      detected: "en",
    });
    await worker.drainSubtitles();
    assert.deepEqual(captionRuns(), ["^en$"]);
    assert.equal(whisper.length, 1);
    assert.equal(fs.readFileSync(`${STEM}.eng.srt`, "utf8"), CUE("whisper"));
  });
}

test("with only automatic, live chat, empty and unsafe tracks Whisper supplies all translations", async (t) => {
  const { worker, whisper } = rig(t, {
    taskIds: [ENG, CHT, JPN],
    captions: "creator_source",
    detected: "en",
    info: { language: "de", subtitles: { live_chat: [{}], "../en": [{}], en: [] }, automatic_captions: { en: [{}] } },
  });
  await worker.drainSubtitles();
  assert.deepEqual(captionRuns(), []);
  assert.equal(whisper.length, 1);
  assert.equal(whisper[0].language, "auto");
  assert.deepEqual(
    jobs()
      .map((job) => job[0])
      .sort(),
    [CHT, JPN].sort(),
  );
  assert.ok(jobs().every((job) => job[1] === `Short talk [${VID}].eng.srt`));
});
