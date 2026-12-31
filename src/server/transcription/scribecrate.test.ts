import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import express from "express";
import { transcriptionRetryRequest } from "../../shared/transcription.js";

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
const { whisperWait } = await import("./backend-wait.js");
const { transcriptionWork, WorkStore } = await import("./work.js");
const { createWorkPlan, publicWorkPlan } = await import("./work-plan.js");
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
  task: "transcribe",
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
const activeModel = { id: "large-v3", object: "model", owned_by: "faster-whisper" };
const models = { object: "list", data: [activeModel] };
let modelReply: unknown = models;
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
const decoding = {
  scribecrate_temperature: "0.25",
  scribecrate_beam_size: "7",
  scribecrate_initial_prompt: "台北, Taipei",
  scribecrate_word_timestamps: "1",
};

test("the speech tabs reject unknown probes and invalid recognition settings", async () => {
  assert.equal((await fetch(api + "/transcribe/health?provider=unknown")).status, 400);
  for (const patch of [
    { scribecrate_temperature: "1.1" },
    { scribecrate_temperature: "NaN" },
    { scribecrate_beam_size: "1.5" },
    { scribecrate_word_timestamps: "yes" },
    { scribecrate_initial_prompt: "x".repeat(2001) },
  ] as Record<string, string>[]) {
    assert.equal((await save(patch)).status, 400);
  }
  assert.equal(calls.length, 0);
});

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

test("the queue freezes recognition settings, YouTube reads live ones, and history keeps the provider", async () => {
  reply = sample;
  assert.equal((await save({ ...settings, ...decoding })).status, 200);
  const [item] = transcriptionWork.store.enqueue([{ kind: "file", input: video("Frozen"), request: {} }]);
  assert.doesNotMatch(JSON.stringify(publicWorkPlan(item.plan)), /Taipei|test-secret/);
  assert.equal(
    (
      await save({
        scribecrate_temperature: "0",
        scribecrate_beam_size: "",
        scribecrate_initial_prompt: "",
        scribecrate_word_timestamps: "0",
      })
    ).status,
    200,
  );
  transcriptionWork.start();
  await transcriptionWork.idle();
  assert.equal(transcriptionWork.store.get(item.id)?.status, "succeeded");
  const form = uploads.at(-1)!;
  assert.equal(form.get("temperature"), "0.25");
  assert.equal(form.get("beam"), "7");
  assert.equal(form.get("prompt"), "台北, Taipei");
  assert.equal(form.get("timestamp_granularities[]"), "word");

  const [entry] = transcriptionHistory.listRecent(1);
  const retry = { kind: "file" as const, input: source, request: { advancedOptions: entry.advancedOptions } };
  assert.deepEqual(createWorkPlan(retry).effective.advanced_options, entry.advancedOptions);
  const native = createWorkPlan(retry, { ...settings, transcription_provider: "whisper" });
  assert.equal(native.effective.advanced_options, undefined);
  assert.doesNotMatch(JSON.stringify(native), /Taipei/);

  await transcribeWithWhisper({ mediaPath: video("Live"), language: "auto" }, () => {});
  const live = uploads.at(-1)!;
  assert.equal(live.get("temperature"), "0");
  for (const key of ["beam", "prompt", "timestamp_granularities[]"]) assert.equal(live.has(key), false);
  const [latest] = transcriptionHistory.listRecent(1);
  const replay = createWorkPlan(
    { ...retry, request: { advancedOptions: latest.advancedOptions } },
    { ...settings, ...decoding },
  );
  assert.deepEqual(replay.effective.advanced_options, latest.advancedOptions);
});

test("per-run recognition values override individual service defaults, including false and zero", () => {
  const plan = createWorkPlan(
    {
      kind: "file",
      input: source,
      request: { advancedOptions: { temperature: 0, word_timestamps: false, initial_prompt: "東京" } },
    },
    { ...settings, ...decoding },
  );
  assert.deepEqual(plan.effective.advanced_options, {
    provider: "scribecrate",
    temperature: 0,
    word_timestamps: false,
    initial_prompt: "東京",
    beam_size: 7,
  });
  assert.doesNotMatch(JSON.stringify(publicWorkPlan(plan)), /東京|Taipei/);
});

function submit(inputs: unknown[], route = "/transcribe/work") {
  return fetch(api + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ inputs }),
  });
}

test("invalid ScribeCrate options reject the whole preview and submission before dispatch", async () => {
  await save(settings);
  const first = { kind: "file", input: video("Batch"), request: {} };
  const before = transcriptionWork.store.list().length;
  const requests = calls.length;
  for (const advancedOptions of [
    { beam_size: 0 },
    { temperature: 1.1 },
    { word_timestamps: "false" },
    { initial_prompt: ["secret"] },
    { provider: "other" },
  ]) {
    const second = { kind: "file", input: source, request: { advancedOptions } };
    for (const route of ["/transcribe/work/plan", "/transcribe/work"]) {
      const res = await submit([first, second], route);
      assert.equal(res.status, 400);
      assert.doesNotMatch(await res.text(), /secret/);
    }
  }
  assert.equal(transcriptionWork.store.list().length, before);
  assert.equal(calls.length, requests);
});

test("repairing an active key resumes the same queued API job and publishes the note and actual model", async (t) => {
  reply = sample;
  await save({ ...settings, ...decoding, transcription_backend_token: "bad" });
  const health = await (await fetch(api + "/transcribe/health")).json();
  assert.equal(health.ok, false);
  assert.equal(health.endpointReachable, true);
  assert.equal(health.health.tokenAccepted, false);
  const count = uploads.length;
  const input = video("Repair");
  const res = await submit([{ kind: "file", input, request: { exportNote: true } }]);
  assert.equal(res.status, 202);
  const [job] = (await res.json()).items;
  t.after(() => {
    transcriptionWork.cancel(job.id);
  });
  await transcriptionWork.idle();
  assert.equal(whisperWait.status()?.cause, "auth");
  assert.equal(transcriptionWork.store.get(job.id)?.backendLosses, 0);
  assert.equal(uploads.length, count);
  assert(!transcriptionHistory.listRecent(50).some((entry) => entry.inputPath === input));
  assert.equal((await save({ scribecrate_backend_token: "test-secret" })).status, 200);
  await t.waitFor(() => assert.equal(whisperWait.isWaiting(), false), { timeout: 3000 });
  await transcriptionWork.idle();
  const url = api + "/transcribe/work/" + job.id;
  const result = await (await fetch(url)).json();
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(result.provider, "scribecrate");
  assert.equal(result.model, "large-v3");
  assert.equal(result.plan.provider, result.provider);
  assert.equal(result.noteReady, true);
  assert.doesNotMatch(JSON.stringify(result), /Taipei|test-secret/);
  assert.match(await (await fetch(url + "/download?format=note")).text(), /こんにちは/);
  assert.match(await (await fetch(url + "/download")).text(), /00:00:01,023 --> 00:00:03,810/);
  assert.equal(uploads.length, count + 1);
});

test("queued work and history retries isolate both providers' prompts, hardware and credentials", async () => {
  reply = sample;
  const nativeCalls: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const native = await serve(async (req, res) => {
    nativeCalls.push(req.url + " " + req.headers.authorization);
    if (req.url?.startsWith("/health")) return res.end(JSON.stringify({ ok: true, service: "subsmelt-whisper" }));
    if (req.url !== "/transcribe/upload/stream") return res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const form = await new Response(Buffer.concat(chunks), {
      headers: { "content-type": req.headers["content-type"] ?? "" },
    }).formData();
    requests.push(JSON.parse(String(form.get("request"))));
    res.end(JSON.stringify({ type: "result", ok: true, content: "Hello", segments: 1, language: "en" }) + "\n");
  });
  const local = {
    transcription_provider: "whisper",
    whisper_backend_url: native,
    whisper_backend_token: "local-key",
    transcription_model: "small",
    transcription_device: "cpu",
  };
  await save({ ...settings, ...decoding });
  const [remoteJob] = transcriptionWork.store.enqueue([
    {
      kind: "file",
      input: video("To native"),
      request: {
        language: "fr",
        model: "ignored",
        device: "cuda",
        forceRecognition: true,
        advancedOptions: { initial_prompt: "only remote", beam_size: 9 },
      },
    },
  ]);
  assert.equal((await save(local)).status, 200);
  transcriptionWork.start();
  await transcriptionWork.idle();
  assert.equal(transcriptionWork.store.get(remoteJob.id)?.provider, "whisper");
  assert.deepEqual(nativeCalls, ["/health Bearer local-key", "/transcribe/upload/stream Bearer local-key"]);
  assert.equal(requests[0].model, "small");
  assert.equal(requests[0].language, "fr");
  assert.equal(requests[0].device, "cpu");
  assert.equal(requests[0].advanced_options, undefined);
  assert.equal(requests[0].force_recognition, undefined);
  const [entry] = transcriptionHistory.listRecent(1);
  const nativeRetry = transcriptionRetryRequest({
    ...entry,
    provider: undefined,
    model: "large",
    device: "cuda",
    forceRecognition: true,
    advancedOptions: { initial_prompt: "only native", beam_size: 2 },
  });
  const pending = { kind: "file" as const, input: video("To ScribeCrate"), request: nativeRetry };
  const [localJob] = transcriptionWork.store.enqueue([pending]);
  assert.equal(localJob.plan?.effective.advanced_options?.initial_prompt, "only native");
  assert.equal((await save({ transcription_provider: "scribecrate" })).status, 200);
  assert.doesNotMatch(JSON.stringify(createWorkPlan(pending)), /only native/);
  transcriptionWork.start();
  await transcriptionWork.idle();
  const completed = transcriptionWork.store.get(localJob.id);
  assert.equal(completed?.status, "succeeded", completed?.error);
  assert.equal(completed.provider, "scribecrate");
  assert.equal(completed.model, "large-v3");
  const form = uploads.at(-1)!;
  assert.equal(form.get("prompt"), decoding.scribecrate_initial_prompt);
  assert.equal(form.get("beam"), "7");
  assert.equal(form.get("language"), "fr");
  assert.equal(form.has("request"), false);
  const [remote] = transcriptionHistory.listRecent(1);
  const retry = transcriptionRetryRequest(remote);
  assert.equal(retry.model, undefined);
  assert.equal(retry.device, undefined);
  assert.equal(retry.advancedOptions.provider, "scribecrate");
  const replay = createWorkPlan({ ...pending, request: retry }, local);
  assert.equal(replay.effective.model, "small");
  assert.equal(replay.effective.advanced_options, undefined);
});

test("a provider change during discovery leaves the upload on its checked connection", async () => {
  const hits: string[] = [];
  const local = await serve((req, res) => {
    hits.push("native " + req.url + " " + req.headers.authorization);
    res.end(JSON.stringify({ models: [{ id: "tiny" }], lines: [] }));
  });
  const remote = await serve(async (req, res) => {
    hits.push(req.url + " " + req.headers.authorization);
    if (req.url === "/v1/models") {
      const switched = await save({
        transcription_provider: "whisper",
        whisper_backend_url: local,
        whisper_backend_token: "local-token",
      });
      if (!switched.ok) return res.writeHead(400).end();
      return res.end(JSON.stringify(models));
    }
    req.resume();
    res.end(JSON.stringify(sample));
  });
  assert.equal(
    (await save({ ...settings, transcription_backend_url: remote, transcription_backend_token: "remote-token" }))
      .status,
    200,
  );
  const result = await transcribeWithWhisper({ mediaPath: video("Switch"), language: "auto" }, () => {});
  assert.equal(result.model, "large-v3");
  assert.equal((await (await fetch(api + "/whisper/models")).json()).models[0].id, "tiny");
  assert.equal((await (await fetch(api + "/transcription/logs?lines=3")).json()).ok, true);
  assert.deepEqual(hits, [
    "/v1/models Bearer remote-token",
    "/v1/audio/transcriptions Bearer remote-token",
    "native /models Bearer local-token",
    "native /logs?lines=3 Bearer local-token",
  ]);
  await save(settings);
});

test("a restarted queue reuses the same plan with server-selected beam size", () => {
  const file = path.join(root, "restarted.json");
  const plan = (item: Parameters<typeof createWorkPlan>[0]) => createWorkPlan(item, settings);
  const input = { kind: "file" as const, input: source, request: { audioStreamIndex: 0 } };
  const [job] = new WorkStore(file, plan).enqueue([input]);
  const [reused] = new WorkStore(file, plan).enqueue([input]);
  assert.equal(reused.id, job.id);
  assert.equal(reused.plan?.effective.audio_stream_index, 0);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /test-secret|127\.0\.0\.1/);
});

test("a native connection pointing at a public ScribeCrate health page never receives a file", async () => {
  const hits: string[] = [];
  const wrong = await serve((req, res) => {
    hits.push(req.url ?? "");
    res.end(JSON.stringify({ status: "ok", model: "base" }));
  });
  assert.equal(
    (await save({ transcription_provider: "whisper", whisper_backend_url: wrong, whisper_backend_token: "" })).status,
    200,
  );
  await assert.rejects(
    transcribeWithWhisper({ mediaPath: video("Mismatch"), language: "auto" }, () => {}),
    /Invalid SubSmelt health/,
  );
  assert.deepEqual(hits, ["/health"]);
  await save(settings);
});

test("word timings trim matching speech, preserve original text and speakers, and skip blank segments", async () => {
  const timed = buildTranscriptionRequest({
    videoPath: source,
    mediaDir: media,
    settings: { ...settings, ...decoding },
  });
  const run = (words: unknown, align = true) => {
    reply = {
      ...sample,
      segments: [sample.segments[0], sample.segments[1], { ...sample.segments[2], text: "A B!" }],
      words,
    };
    return transcribeFileWithBackendUpload(backend + "/speech", align ? timed : request, source, {
      provider: "scribecrate",
      token: "test-secret",
    });
  };
  const words = [
    { word: "phantom", start: 0, end: 0.8 },
    { word: "こんにちは", start: 1.2, end: 3.7 },
    { word: "A", start: 4.2, end: 4.5 },
    { word: "B!", start: 4.7, end: 5.9 },
  ];
  assert.equal(
    (await run(words)).content,
    "1\n00:00:01,200 --> 00:00:03,700\nこんにちは\n\n2\n00:00:04,200 --> 00:00:05,900\n[SPEAKER_01] A B!\n",
  );
  const original = (await run(words, false)).content;
  assert.match(original ?? "", /00:00:04,000 --> 00:00:06,000/);
  for (const invalid of [
    undefined,
    [{ word: "partial", start: 1.1, end: 3 }],
    [{ word: "こんにちは", start: 0.8, end: 3 }],
    [...words].reverse(),
    [{ word: "oops" }],
  ]) {
    assert.equal((await run(invalid)).content, original);
  }
});

test("invalid per-job recognition parameters never leave the app", async () => {
  const count = uploads.length;
  for (const advanced_options of [{ temperature: 1.01 }, { beam_size: 0 }, { initial_prompt: "x".repeat(2001) }])
    await assert.rejects(
      transcribeFileWithBackendUpload(backend + "/speech", { ...request, advanced_options }, source, {
        provider: "scribecrate",
        token: "test-secret",
      }),
      /Invalid ScribeCrate recognition settings/,
    );
  assert.equal(uploads.length, count);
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
  try {
    for (modelReply of [
      { data: [] },
      { ...models, object: "model" },
      { data: [{ ...activeModel, object: "other" }] },
      { data: [{ ...activeModel, owned_by: "other" }] },
    ])
      await assert.rejects(run(), /Invalid ScribeCrate model list/);
    modelReply = { data: [{ id: "large-v3" }] };
    const health = await (await fetch(api + "/transcribe/health")).json();
    assert.deepEqual(health.health.capabilities.models, ["large-v3"]);
    assert.equal(uploads.length, count);
  } finally {
    modelReply = models;
  }
});

test("model startup waits without costing a YouTube backend loss", async () => {
  await save(settings);
  status = 503;
  reply = { detail: "Model is not loaded yet. Please retry." };
  try {
    await assert.rejects(
      transcribeWithWhisper({ mediaPath: video("Starting"), language: "auto" }, () => {}),
      (error) => {
        assert(error instanceof BackendUnreachableError);
        assert.equal(error.lostTheRun, false);
        assert.equal(error.outage.waitCause, "busy");
        assert.equal(error.outage.message, "ScribeCrate is loading its model.");
        return true;
      },
    );
  } finally {
    status = 200;
    reply = sample;
  }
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
    { provider: "scribecrate", token: "test-secret", signal, timeoutSeconds },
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

test("short cues span at least one ASS tick while millisecond formats keep their original times", async () => {
  reply = { language: "ja", segments: [{ start: 1.991, end: 1.993, text: "こんにちは" }] };
  assert.match((await upload("ass")).content ?? "", /Dialogue: 0,0:00:01\.99,0:00:02\.00,.*こんにちは/);
  assert.match((await upload("srt")).content ?? "", /00:00:01,991 --> 00:00:01,993/);
});

test("server-specific beam limits are actionable without reflecting private diagnostics", async () => {
  const run = () =>
    transcribeFileWithBackendUpload(
      backend + "/speech",
      {
        ...request,
        advanced_options: { beam_size: 9 },
      },
      source,
      { provider: "scribecrate", token: "test-secret" },
    );
  status = 400;
  try {
    reply = { detail: "beam must be less than or equal to 5. test-secret" };
    await assert.rejects(run(), {
      message: "ScribeCrate allows a beam size up to 5. Reduce Beam size or leave it blank in Speech-to-text settings.",
    });
    reply = { detail: "other failure: test-secret" };
    await assert.rejects(run(), { message: "Transcription backend returned HTTP 400" });
  } finally {
    status = 200;
    reply = sample;
  }
});

test("an already cancelled upload stops before fetch opens the multipart stream", async (t) => {
  const stream = t.mock.method(File.prototype, "stream");
  await assert.rejects(upload("srt", AbortSignal.abort()), /cancelled/);
  assert.equal(stream.mock.callCount(), 0);
});

test("malformed transcripts, redirects and timeouts fail without a legacy retry", async () => {
  const count = uploads.length;
  for (reply of [
    { text: "missing segments" },
    { ...sample, task: "translate" },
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
    waitCause: "proxy",
    message: "Transcription backend returned HTTP 503",
  });
  status = 307;
  await assert.rejects(upload("srt"), /fetch failed/);
  status = 0;
  await assert.rejects(upload("srt", undefined, 0.15), /timed out/);
  assert.equal(uploads.length, count + 8);
  assert(!calls.some((call) => call.includes("untrusted") || call.includes("/transcribe/upload")));
});
