import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import express from "express";
import type { FileUploadOptions } from "./http-upload.js";
import { transcriptionRetryRequest } from "../../shared/transcription.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lemonade-test-")));
const media = path.join(root, "media");
fs.mkdirSync(media);
Object.assign(process.env, {
  DATA_DIR: path.join(root, "data"),
  CONFIG_DIR: path.join(root, "config"),
  MEDIA_DIR: media,
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { registerSettingsTasksRoutes } = await import("../routes/settings-tasks.js");
const { registerTranscriptionRoutes } = await import("../routes/transcription.js");
const { transcriptionWork } = await import("./work.js");
const { createWorkPlan, workOverrides } = await import("./work-plan.js");
const { transcribeFileWithBackendUpload } = await import("./http-upload.js");
const { buildTranscriptionRequest } = await import("./request.js");
const { transcriptionHistory } = await import("../transcription-history.js");
const { getAllSettings } = await import("../config.js");

async function serve(handler: http.RequestListener) {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

// The shape Lemonade 2026.52.0 returned for whisper.cpp, trimmed.
const japanese = {
  detected_language: "japanese",
  duration: 7.5,
  language: "japanese",
  language_probabilities: { en: 0.02, ja: 0.97 },
  segments: [
    { id: 0, start: 1.02, end: 3.8, text: " こんにちは", tokens: [1], words: [] },
    { id: 1, start: 4, end: 6, text: "字幕", tokens: [2], words: [] },
  ],
};
const listed = {
  object: "list",
  data: [
    { id: "Gemma-4-26B", recipe: "llamacpp", size: 18, downloaded: true, labels: ["chat", "vision"] },
    { id: "Moonshine-Tiny", recipe: "moonshine", size: 0.2, downloaded: false, labels: ["transcription"] },
    { id: "Whisper-Large-v3", recipe: "whispercpp", size: 3.1, downloaded: true, labels: ["transcription", "hot"] },
    { id: "Whisper-Small", recipe: "whispercpp", size: 0.488, downloaded: false, labels: ["transcription"] },
  ],
};
let reply: unknown;
/** Answers to give before settling on `reply`. */
let first: unknown[];
let status: number;
let calls: string[];
let uploads: FormData[];
let downloads: Record<string, unknown>[];
let asked: unknown[];
beforeEach(() => {
  downloads = [{ id: "model:Gemma-4-26B", type: "model" }];
  asked = [];
  reply = japanese;
  first = [];
  status = 200;
  calls = [];
  uploads = [];
});
const lemonade = await serve(async (req, res) => {
  calls.push(req.method + " " + req.url);
  if (req.headers.authorization !== "Bearer test-secret") return res.writeHead(401).end();
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/v1/models?show_all=true") return res.end(JSON.stringify(listed));
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (req.url === "/v1/downloads") return res.end(JSON.stringify(downloads));
  if (req.url === "/v1/pull" || req.url === "/v1/downloads/control") {
    asked.push(JSON.parse(Buffer.concat(chunks).toString()));
    return res.end("{}");
  }
  uploads.push(
    await new Response(Buffer.concat(chunks), {
      headers: { "content-type": req.headers["content-type"] ?? "" },
    }).formData(),
  );
  res.writeHead(status).end(JSON.stringify(first.shift() ?? reply));
});
const app = express();
app.use(express.json());
registerSettingsTasksRoutes(app);
registerTranscriptionRoutes(app);
const api = (await serve(app)) + "/api";
const save = (patch: Record<string, string>) =>
  fetch(api + "/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });

const ffmpeg = process.env.SUBSMELT_FFMPEG || "ffmpeg";
const hasFfmpeg = spawnSync(ffmpeg, ["-version"]).status === 0;
const speechTest = hasFfmpeg ? test : test.skip;

function video(name: string, audio = "sine", seconds = 1) {
  const file = path.join(media, name + ".mkv");
  if (!hasFfmpeg) fs.writeFileSync(file, "");
  else
    execFileSync(ffmpeg, [
      ...["-loglevel", "error", "-y", "-f", "lavfi", "-t", String(seconds), "-i", audio],
      ...["-f", "lavfi", "-i", `color=size=16x16:rate=1:duration=${seconds}`, file],
    ]);
  return file;
}
const source = video("Sample");
const request = (language = "auto") =>
  buildTranscriptionRequest({
    videoPath: source,
    mediaDir: media,
    settings: { transcription_provider: "lemonade", transcription_language: language, lemonade_model: "Whisper-Small" },
  });
const transcribe = (language?: string, file = source, options: Partial<FileUploadOptions> = {}) =>
  transcribeFileWithBackendUpload(lemonade, request(language), file, {
    provider: "lemonade",
    token: "test-secret",
    audioOnlyUpload: false,
    ...options,
  });

speechTest("a video is transcribed through Lemonade once it is the active service", async () => {
  assert.equal(
    (
      await save({
        transcription_enabled: "1",
        transcription_provider: "lemonade",
        lemonade_backend_url: lemonade,
        lemonade_backend_token: "test-secret",
        transcription_audio_only_upload: "0",
      })
    ).status,
    200,
  );
  const saved = await (await fetch(api + "/settings")).json();
  assert.equal(saved.transcription_provider, "lemonade");
  assert.equal(saved.transcription_backend_url, lemonade);
  assert.equal(saved.lemonade_model, "Whisper-Large-v3");
  assert.doesNotMatch(JSON.stringify(saved), /test-secret/);

  const health = await (await fetch(api + "/transcribe/health?provider=lemonade")).json();
  assert.equal(health.ok, true);
  assert.deepEqual(health.health.capabilities.lemonadeModels, [
    { id: "Whisper-Small", sizeGb: 0.488, downloaded: false },
    { id: "Whisper-Large-v3", sizeGb: 3.1, downloaded: true },
  ]);
  assert.equal((await fetch(api + "/whisper/models")).status, 409);

  // The model of an unlabelled request was picked for SubSmelt's own backend.
  const [item] = transcriptionWork.store.enqueue([{ kind: "file", input: source, request: { model: "small" } }]);
  transcriptionWork.start();
  await transcriptionWork.idle();
  const work = transcriptionWork.store.get(item.id);
  assert.equal(work?.status, "succeeded", work?.error);
  assert.equal(work.outputPath, path.join(media, "Sample.jpn.srt"));
  assert.equal(
    fs.readFileSync(work.outputPath, "utf8"),
    "1\n00:00:01,020 --> 00:00:03,800\nこんにちは\n\n2\n00:00:04,000 --> 00:00:06,000\n字幕\n",
  );

  const [form] = uploads;
  const file = form.get("file");
  assert(file instanceof File);
  assert.equal(file.name, "audio.wav", "audio goes out even with audio-only upload off");
  assert.equal(form.get("model"), "Whisper-Large-v3");
  assert.equal(form.get("response_format"), "verbose_json");
  assert.equal(form.get("language"), null);

  const [entry] = transcriptionHistory.listRecent(1);
  assert.equal(entry.provider, "lemonade");
  assert.equal(entry.model, "Whisper-Large-v3");
  assert.equal(transcriptionRetryRequest(entry).model, undefined, "a retry uses the model chosen since");
});

test("a queued job keeps its Lemonade model, and drops it when the service changes", () => {
  const settings = { ...getAllSettings(), transcription_provider: "lemonade", lemonade_model: "Whisper-Medium" };
  const plan = createWorkPlan({ kind: "file", input: source, request: {} }, settings);
  const replay = (provider: string) =>
    buildTranscriptionRequest({
      videoPath: source,
      mediaDir: media,
      settings: { ...settings, transcription_provider: provider, lemonade_model: "Whisper-Tiny" },
      overrides: workOverrides({}, plan),
    });
  assert.equal(replay("lemonade").model, "Whisper-Medium");
  assert.equal(replay("whisper").model, getAllSettings().transcription_model);
});

speechTest("the detected language is a code, or unknown when Lemonade gives none", async () => {
  assert.equal((await transcribe()).language, "ja");
  assert.equal((await transcribe("zh-TW")).language, "zh-TW");
  assert.equal(uploads[1].get("language"), "zh");
  reply = { ...japanese, language_probabilities: undefined };
  assert.equal((await transcribe()).language, undefined);
  reply = { ...japanese, language: "ja", language_probabilities: undefined };
  assert.equal((await transcribe()).language, "ja");
});

speechTest("Chinese is named by the script it is written in, and asked for in Traditional", async () => {
  const chinese = (text: string) => ({
    ...japanese,
    language_probabilities: { zh: 0.99 },
    segments: [{ start: 0, end: 2, text }],
  });
  reply = chinese("今天我们要测试字幕功能");
  assert.equal((await transcribe()).language, "zh-CN");
  reply = chinese("今天我們要測試字幕功能");
  assert.equal((await transcribe()).language, "zh-TW");
  reply = chinese("你好");
  assert.equal((await transcribe()).language, "zh");
  await transcribe("zh-TW");
  await transcribe("zh-CN");
  assert.deepEqual(
    uploads.map((form) => form.has("prompt")),
    [false, true, false, true, false, true, true, false],
    "detected Chinese is asked for again in Traditional",
  );

  uploads = [];
  first = [{ ...chinese("今天我们要测试"), language_probabilities: { zh: 0.6 } }];
  reply = { ...chinese("今天我們要測試"), language_probabilities: { zh: 0.6 } };
  assert.equal((await transcribe()).content, "1\n00:00:00,000 --> 00:00:02,000\n今天我們要測試\n");
  assert.equal(uploads.length, 2, "an unsure guess is asked for again too");
});

speechTest("segments without length or out of order keep their text", async () => {
  reply = {
    ...japanese,
    segments: [
      { start: 1, end: 3, text: "one" },
      { start: 3, end: 3, text: "two" },
      { start: 2.9, end: 5, text: "three" },
    ],
  };
  assert.equal(
    (await transcribe()).content,
    "1\n00:00:01,000 --> 00:00:03,000\none\n\n2\n00:00:03,000 --> 00:00:03,100\ntwo\n\n3\n00:00:03,000 --> 00:00:05,000\nthree\n",
  );
});

speechTest("music heard as a lone full stop is no speech, and no subtitle outlasts the video", async () => {
  reply = { ...japanese, segments: [{ start: 0, end: 20, text: " ." }] };
  assert.equal((await transcribe()).segments, 0);
  reply = { ...japanese, duration: 12, segments: [{ start: 10, end: 29.98, text: "さようなら" }] };
  assert.equal((await transcribe()).content, "1\n00:00:10,000 --> 00:00:12,000\nさようなら\n");
});

speechTest("a long video goes out in pieces cut in a pause, with progress and one language", async () => {
  const long = video("Long", "aevalsrc='0.3*sin(1400*t)*not(between(t,50,52))'", 90);
  const progress: number[] = [];
  const live: number[] = [];
  const result = await transcribe("auto", long, {
    onProgress: ({ pct }) => progress.push(pct),
    onSegment: ({ start }) => live.push(start),
  });
  assert.equal(uploads.length, 2);
  const cut = ((uploads[0].get("file") as File).size - 44) / 32_000;
  assert(cut > 50 && cut < 52, `cut at ${cut}s`);
  assert.deepEqual(progress, [Math.round((cut / 90) * 100), 100]);
  assert.deepEqual(live, [1.02, 4, cut + 1.02, cut + 4]);
  assert.equal(result.segments, 4);
  assert.deepEqual(
    uploads.map((form) => form.get("language")),
    [null, "ja"],
  );
});

speechTest("a piece where Whisper loops is tried again, and never saved as a loop", async () => {
  const loop = {
    ...japanese,
    duration: 60,
    segments: Array.from({ length: 30 }, (_, i) => ({ start: i, end: i + 1, text: i ? "again" : "hello" })),
  };
  first = [loop];
  assert.equal((await transcribe()).segments, 2);
  assert.equal(uploads.length, 2);

  uploads = [];
  reply = loop;
  const kept = await transcribe();
  assert.equal(uploads.length, 3);
  assert.equal(kept.segments, 2, "each line once");
});

speechTest("digital silence is never sent, so Whisper cannot invent a line for it", async () => {
  assert.equal((await transcribe("auto", video("Silent", "anullsrc", 3))).segments, 0);
  assert.equal(uploads.length, 0);
});

test("a speech model is downloaded, followed and cancelled on the Lemonade server", async () => {
  const saved = await save({ lemonade_backend_url: lemonade, lemonade_backend_token: "test-secret" });
  assert.equal(saved.status, 200);
  const ask = async (method = "GET", model = "Whisper-Small") => {
    const response = await fetch(`${api}/lemonade/models/${model}/download`, { method });
    return { status: response.status, body: await response.json() };
  };
  const job = (status: string, running: boolean) => [
    { id: "model:Gemma-4-26B", type: "model" },
    {
      id: "model:Whisper-Small",
      model_name: "Whisper-Small",
      status,
      running,
      cumulative_bytes_downloaded: 50,
      total_download_size: 200,
    },
  ];
  assert.deepEqual((await ask()).body, { download: null });

  downloads = job("downloading", true);
  const downloading = { download: { status: "downloading", downloadedBytes: 50, totalBytes: 200 } };
  assert.deepEqual((await ask("POST")).body, downloading);
  assert.deepEqual((await ask()).body, downloading);
  await ask("DELETE");
  assert.deepEqual(asked, [
    { model_name: "Whisper-Small", stream: true, subscribe: false },
    { id: "model:Whisper-Small", action: "cancel" },
  ]);

  downloads = job("cancelled", true);
  assert.equal((await ask()).body.download.status, "cancelling");
  downloads = job("cancelled", false);
  assert.equal((await ask()).body.download.status, "cancelled");
  downloads = job("error", false);
  assert.equal((await ask()).body.download.status, "failed");

  // A chat model on the same server can be over 100 GB.
  asked = [];
  assert.equal((await ask("POST", "Gemma-4-26B")).status, 502);
  assert.deepEqual(asked, []);
});

speechTest("failures say what to change and never repeat the server's text", async () => {
  status = 404;
  reply = { error: { code: "model_not_found", message: "private detail" } };
  await assert.rejects(transcribe(), /Lemonade has no model named Whisper-Small\. Choose another/);
  status = 500;
  reply = { error: { code: "internal", message: "private detail" } };
  await assert.rejects(transcribe(), (error: Error) => !error.message.includes("private detail"));
  status = 200;
  reply = { text: "no segments" };
  await assert.rejects(transcribe(), /Invalid Lemonade transcript/);
});

test("a rejected key is reported as one", async () => {
  await save({ lemonade_backend_token: "wrong" });
  const health = await (await fetch(api + "/transcribe/health?provider=lemonade")).json();
  assert.equal(health.ok, false);
  assert.equal(health.health.tokenAccepted, false);
});
