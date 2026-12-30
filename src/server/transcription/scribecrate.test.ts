import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import express from "express";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scribecrate-test-")));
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
const { transcribeWithWhisper, BackendUnreachableError } = await import("../youtube/whisper.js");
const { transcribeFileWithBackendUpload } = await import("./http-upload.js");
const { buildTranscriptionRequest } = await import("./request.js");
const { NoSpeechError } = await import("./runtime.js");
const { transcriptionHistory } = await import("../transcription-history.js");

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

const sample = {
  language: "ja",
  duration: 7.5,
  text: "Do not use aggregate text",
  segments: [
    { start: 0, end: 0.9, text: " <i></i>\u200b ", speaker: "SPEAKER_00" },
    { start: 1.023, end: 3.81, text: " こんにちは " },
    { start: 4, end: 6, text: "字幕", speaker: "SPEAKER_01" },
  ],
};
let reply: unknown = sample;
let status = 200;
let modelReply: unknown = { object: "list", data: [{ id: "large-v3" }] };
const calls: string[] = [];
const uploads: FormData[] = [];
const backend = await serve(async (req, res) => {
  calls.push(req.method + " " + req.url);
  if (req.headers.authorization !== "Bearer test-secret") return res.writeHead(401).end();
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/speech/v1/models") return res.end(JSON.stringify(modelReply));
  if (req.url !== "/speech/v1/audio/transcriptions") return res.writeHead(404).end();
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  uploads.push(
    await new Response(Buffer.concat(chunks), {
      headers: { "content-type": req.headers["content-type"] ?? "" },
    }).formData(),
  );
  if (status === 307) res.setHeader("Location", "/untrusted");
  if (status !== 0) res.writeHead(status).end(JSON.stringify(reply));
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
const settings = {
  transcription_enabled: "1",
  transcription_backend_url: backend + "/speech/",
  transcription_provider: "scribecrate",
  transcription_backend_token: "test-secret",
  transcription_audio_only_upload: "0",
  transcription_language: "auto",
};
function video(name: string) {
  const file = path.join(media, name + ".mkv");
  fs.writeFileSync(file, "synthetic audio");
  return file;
}
const source = video("Sample");

test("switching providers uses authenticated discovery, the work queue and the YouTube fallback", async () => {
  assert.equal((await (await fetch(api + "/settings")).json()).transcription_provider, "whisper");
  assert.equal((await save({ transcription_provider: "unknown" })).status, 400);
  assert.equal((await save(settings)).status, 200);
  const saved = await (await fetch(api + "/settings")).json();
  assert.equal(saved.transcription_provider, "scribecrate");
  assert.doesNotMatch(JSON.stringify(saved), /test-secret/);
  const health = await (await fetch(api + "/transcribe/health")).json();
  assert.equal(health.health.service, "scribecrate");
  assert.equal(health.health.tokenAccepted, true);
  assert.deepEqual(health.health.capabilities.models, ["large-v3"]);
  assert.equal((await fetch(api + "/whisper/models/small", { method: "DELETE" })).status, 409);
  assert.equal((await (await fetch(api + "/transcription/logs")).json()).reason, "unsupported");
  const [item] = transcriptionWork.store.enqueue([
    {
      kind: "file",
      input: source,
      request: { model: "native", advancedOptions: { beam_size: 4, initial_prompt: "東京", patience: 1.5 } },
    },
  ]);
  transcriptionWork.start();
  await transcriptionWork.idle();
  const work = transcriptionWork.store.get(item.id);
  assert.equal(work?.status, "succeeded", work?.error);
  assert.equal(work.outputPath, path.join(media, "Sample.jpn.srt"));
  assert.equal(
    fs.readFileSync(work.outputPath, "utf8"),
    "1\n00:00:01,023 --> 00:00:03,810\nこんにちは\n\n2\n00:00:04,000 --> 00:00:06,000\n[SPEAKER_01] 字幕\n",
  );
  const [entry] = transcriptionHistory.listRecent(1);
  assert.equal(entry.provider, "scribecrate");
  assert.equal(entry.model, "large-v3");
  const fallback = await transcribeWithWhisper({ mediaPath: video("Playlist"), language: "auto" }, () => {});
  assert.equal(fallback.language, "ja");
  assert.equal(fallback.model, "large-v3");
  assert.equal(fallback.outputPath, path.join(media, "Playlist.jpn.srt"));
  assert.deepEqual(calls, [
    "GET /speech/v1/models",
    "GET /speech/v1/models",
    "POST /speech/v1/audio/transcriptions",
    "GET /speech/v1/models",
    "POST /speech/v1/audio/transcriptions",
  ]);
  const form = uploads[0];
  const file = form.get("file");
  assert(file instanceof File);
  assert.equal(await file.text(), "synthetic audio");
  form.delete("file");
  assert.deepEqual(Object.fromEntries(form), {
    model: "whisper-1",
    response_format: "verbose_json",
    temperature: "0",
    prompt: "東京",
    beam: "4",
  });
});

test("no speech never publishes aggregate text, a blank cue or a speaker label", async () => {
  await save(settings);
  reply = { ...sample, segments: [sample.segments[0]] };
  await assert.rejects(
    transcribeWithWhisper({ mediaPath: video("Quiet"), language: "auto" }, () => {}),
    NoSpeechError,
  );
  assert.deepEqual(
    fs.readdirSync(media).filter((name) => name.startsWith("Quiet.")),
    ["Quiet.mkv"],
  );
});

test("a refused key or invalid model list stops the request before media is sent", async () => {
  const count = uploads.length;
  const run = () => transcribeWithWhisper({ mediaPath: video("Rejected"), language: "auto" }, () => {});
  await save({ ...settings, transcription_backend_token: "wrong" });
  await assert.rejects(run(), BackendUnreachableError);
  await save(settings);
  modelReply = { data: [] };
  await assert.rejects(run(), /Invalid ScribeCrate model list/);
  assert.equal(uploads.length, count);
});

const request = buildTranscriptionRequest({
  videoPath: source,
  mediaDir: media,
  settings,
  postAction: "transcribe_and_translate",
});
function upload(format: "srt" | "vtt" | "ass" | "txt", signal?: AbortSignal, timeoutSeconds?: number) {
  return transcribeFileWithBackendUpload(
    backend + "/speech/v1",
    { ...request, language: "zh-TW", output_format: format },
    source,
    { scribecrate: true, token: "test-secret", signal, timeoutSeconds },
  );
}

test("explicit speech language and all local output formats use the original timed segments", async () => {
  reply = sample;
  const vtt = await upload("vtt");
  assert.match(vtt.content ?? "", /^WEBVTT\n\n1\n00:00:01\.023 --> 00:00:03\.810/);
  assert.equal(vtt.segments, 2);
  assert.equal(vtt.duration_seconds, 7.5);
  assert.equal(uploads.at(-1)?.get("language"), "zh");
  assert.match((await upload("ass")).content ?? "", /Dialogue: 0,0:00:01\.02,0:00:03\.81,.*こんにちは/);
  assert.equal((await upload("txt")).content, "こんにちは\n[SPEAKER_01] 字幕\n");
});

test("malformed transcripts, redirects, timeouts and cancellation fail without a legacy retry", async () => {
  const count = uploads.length;
  for (reply of [
    { text: "missing segments" },
    { ...sample, language: "../ja" },
    { ...sample, segments: [{ start: 2, end: 1, text: "bad" }] },
  ])
    await assert.rejects(upload("srt"), /Invalid ScribeCrate/);
  reply = { detail: "test-secret" };
  status = 413;
  await assert.rejects(upload("srt"), /WHISPER_MAX_UPLOAD_MB/);
  status = 503;
  await assert.rejects(upload("srt"), {
    name: "DependencyUnavailableError",
    message: "Transcription backend returned HTTP 503",
  });
  status = 307;
  await assert.rejects(upload("srt"), /fetch failed/);
  status = 0;
  await assert.rejects(upload("srt", undefined, 0.15), /timed out/);
  await assert.rejects(upload("srt", AbortSignal.abort()), /cancelled/);
  assert.equal(uploads.length, count + 7);
  assert(!calls.some((call) => call.includes("untrusted") || call.includes("/transcribe/upload")));
});
