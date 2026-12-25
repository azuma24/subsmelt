import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

// config.ts, scanner.ts and transcription/work.ts read these at import, so point them at a scratch folder first.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-automatic-runs-")));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
fs.mkdirSync(media, { recursive: true });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const config = await import("../config.js");
const db = await import("../db.js");
const { scanAndEnqueue, scanStartsQueue } = await import("../library-scan.js");
const { transcriptionWork } = await import("./work.js");
const { saveFolderSettings } = await import("../folder-settings.js");
const { emptyFolderSettings } = await import("../../shared/folder-settings.js");
const { VIDEO_SETTLE_MS } = await import("../embedded-subtitles.js");

scanStartsQueue.enabled = false;

const srt = (text: string) => `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;
type Mode = "refuse" | "hang" | "transcribe";
const backend = { mode: "refuse" as Mode, uploads: 0, onUpload: () => {} };
const whisper = http.createServer(async (req, res) => {
  for await (const _ of req);
  if (!req.url?.startsWith("/transcribe/upload")) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok", models: [] }));
    return;
  }
  backend.uploads += 1;
  backend.onUpload();
  if (backend.mode === "hang") return;
  if (backend.mode === "refuse") {
    const detail = { code: "no_audio", message: "The file has no audio stream" };
    res.writeHead(422, { "Content-Type": "application/json" }).end(JSON.stringify({ detail }));
    return;
  }
  const result = { type: "result", ok: true, content: srt("こんにちは"), language: "ja", segments: 1 };
  res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(`${JSON.stringify(result)}\n`);
});
whisper.listen(0, "127.0.0.1");
await once(whisper, "listening");
after(() => {
  whisper.closeAllConnections();
  whisper.close();
});

for (const task of config.getTasks()) config.deleteTask(task.id);
config.createTask({
  source_lang: config.AUTO_SOURCE_LANGUAGE,
  target_lang: "Traditional Chinese",
  output_pattern: "{{name}}.chi.srt",
  lang_code: "chi",
});
config.setSettings({
  transcription_enabled: "1",
  transcription_backend_url: `http://127.0.0.1:${(whisper.address() as AddressInfo).port}`,
  transcription_audio_only_upload: "0",
  transcription_missing_subtitle_behavior: "auto_transcribe",
});

beforeEach(() => {
  fs.rmSync(media, { recursive: true, force: true });
  fs.mkdirSync(media);
  Object.assign(backend, { mode: "refuse", uploads: 0, onUpload: () => {} });
});

/** Writes a video and waits until an automatic scan takes it as finished copying. */
async function settledVideo(name: string): Promise<string> {
  const file = path.join(media, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "video");
  await delay(VIDEO_SETTLE_MS + 100);
  return file;
}

async function scan(trigger: "poll" | "full"): Promise<void> {
  await scanAndEnqueue(trigger);
  await transcriptionWork.idle();
}

const runsOf = (video: string) => transcriptionWork.store.list().filter((item) => item.input === video);
const statusesOf = (video: string) => runsOf(video).map((item) => item.status);

test("automatic scans leave a video alone after its transcription failed, until Scan is pressed", async () => {
  const video = await settledVideo("Broken.mkv");

  await scan("poll");
  await scan("poll");
  await scan("poll");
  assert.deepEqual(statusesOf(video), ["failed"]);
  assert.equal(backend.uploads, 1);

  await scan("full");
  assert.deepEqual(statusesOf(video), ["failed", "failed"]);
  await scan("poll");
  assert.equal(backend.uploads, 2);
});

test("automatic scans leave a video alone after its transcription was cancelled, running or queued", async () => {
  const running = await settledVideo("Running.mkv");
  backend.mode = "hang";
  const uploading = new Promise<void>((resolve) => {
    backend.onUpload = resolve;
  });
  await scanAndEnqueue("poll");
  await uploading;
  const [queued] = transcriptionWork.store.enqueue([
    { kind: "file", input: path.join(media, "Queued.mkv"), request: {} },
  ]);
  fs.writeFileSync(queued.input, "video");
  assert.equal(transcriptionWork.cancelAll(), 2);
  await transcriptionWork.idle();
  backend.mode = "refuse";
  await delay(VIDEO_SETTLE_MS + 100);

  await scan("poll");
  assert.deepEqual([statusesOf(running), statusesOf(queued.input)], [["cancelled"], ["cancelled"]]);
});

test("a video replaced after its transcription failed is transcribed by the next automatic scan", async () => {
  const video = await settledVideo("Replaced.mkv");
  await scan("poll");

  backend.mode = "transcribe";
  fs.writeFileSync(video, "a complete copy");
  await delay(VIDEO_SETTLE_MS + 100);
  await scan("poll");

  assert.deepEqual(statusesOf(video), ["failed", "succeeded"]);
});

test("a video replaced while its transcription ran is transcribed by the next automatic scan", async () => {
  const video = await settledVideo("Upgraded.mkv");
  backend.onUpload = () => fs.writeFileSync(video, "a better copy");
  await scan("poll");
  assert.deepEqual(statusesOf(video), ["failed"]);

  Object.assign(backend, { mode: "transcribe", onUpload: () => {} });
  await delay(VIDEO_SETTLE_MS + 100);
  await scan("poll");

  assert.deepEqual(statusesOf(video), ["failed", "succeeded"]);
});

test("a video that changed before its queued run started is transcribed by the next automatic scan", async (t) => {
  const video = await settledVideo("Changed.mkv");
  const start = t.mock.method(transcriptionWork, "start", () => {});
  await scanAndEnqueue("poll");
  start.mock.restore();
  fs.writeFileSync(video, "a complete copy");
  transcriptionWork.start();
  await transcriptionWork.idle();
  assert.deepEqual(statusesOf(video), ["failed"]);
  assert.equal(backend.uploads, 0);

  backend.mode = "transcribe";
  await delay(VIDEO_SETTLE_MS + 100);
  await scan("poll");
  assert.deepEqual(statusesOf(video), ["failed", "succeeded"]);
});

test("transcribe and translate translates the new transcript, not another subtitle of the video", async () => {
  const video = await settledVideo("Film/Movie.mkv");
  const french = path.join(media, "Film", "Movie.fre.srt");
  fs.writeFileSync(french, srt("Bonjour"));
  await saveFolderSettings(
    { ...emptyFolderSettings("Film"), source: { kind: "language", language: "ja", otherLanguages: false } },
    media,
  );
  backend.mode = "transcribe";
  transcriptionWork.store.enqueue([
    { kind: "file", input: video, request: { postAction: "transcribe_and_translate", language: "ja" } },
  ]);
  transcriptionWork.start();
  await transcriptionWork.idle();

  assert.deepEqual(statusesOf(video), ["succeeded"]);
  assert.deepEqual(
    db.listJobPathsAndStatuses().map((job) => path.basename(job.srt_path)),
    ["Movie.jpn.srt"],
  );
});
