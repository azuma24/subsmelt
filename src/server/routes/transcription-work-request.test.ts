import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

// config.ts, scanner.ts and transcription/work.ts read these at import, so point them at a scratch folder first.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-retry-")));
const mediaDir = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = mediaDir;
fs.mkdirSync(path.join(mediaDir, "show"), { recursive: true });

const videoPath = path.join(mediaDir, "show", "Episode 01.mkv");
fs.writeFileSync(videoPath, "video", "utf8");
const secondVideoPath = path.join(mediaDir, "show", "Episode 02.mkv");
fs.writeFileSync(secondVideoPath, "video", "utf8");

const { default: express } = await import("express");
const { setSettings, getTasks, createTask, deleteTask } = await import("../config.js");
const { registerTranscriptionRoutes } = await import("./transcription.js");
const { transcriptionWork, WorkRunner, WorkStore } = await import("../transcription/work.js");
const { createWorkPlan } = await import("../transcription/work-plan.js");
const { scanStartsQueue } = await import("../library-scan.js");
const { getJobs } = await import("../db.js");

const app = express();
app.use(express.json());
registerTranscriptionRoutes(app);
const appServer = app.listen(0, "127.0.0.1");
await once(appServer, "listening");
const appUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
after(() => {
  appServer.closeAllConnections();
  appServer.close();
  fs.rmSync(root, { recursive: true, force: true });
});

// A backend that records each upload's request and answers with a finished subtitle.
async function startBackend(content = "1") {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.url !== "/transcribe/upload/stream") {
      res.writeHead(404).end();
      return;
    }
    const form = await new Response(Buffer.concat(chunks), {
      headers: { "content-type": req.headers["content-type"] ?? "" },
    }).formData();
    bodies.push(JSON.parse(String(form.get("request"))));
    const result = { type: "result", ok: true, content, language: "en", segments: 3 };
    res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(`${JSON.stringify(result)}\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bodies,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

// The Transcribe page retries a history attempt by queueing this request.
async function queueRetry(input: string, request: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${appUrl}/api/transcribe/work`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ inputs: [{ kind: "file", input, request }] }),
  });
  assert.equal(res.status, 202);
  const id = ((await res.json()) as { items: Array<{ id: string }> }).items[0].id;
  await transcriptionWork.idle();
  return id;
}

test("a retry reuses the attempt's model and language, not the current defaults", async () => {
  const backend = await startBackend();
  setSettings({
    transcription_enabled: "1",
    transcription_backend_url: backend.url,
    transcription_audio_only_upload: "0",
    transcription_model: "small",
    transcription_language: "en",
  });
  try {
    await queueRetry(videoPath, {
      postAction: "transcribe_only",
      outputFormat: "srt",
      model: "nemotron-3.5-asr",
      language: "ja",
    });
    assert.deepEqual(
      backend.bodies.map(({ model, language }) => ({ model, language })),
      [{ model: "nemotron-3.5-asr", language: "ja" }],
    );
  } finally {
    backend.close();
  }
});

test("a run leaves a low-RAM check to the backend", async () => {
  const backend = await startBackend();
  setSettings({
    transcription_enabled: "1",
    transcription_backend_url: backend.url,
    transcription_audio_only_upload: "0",
  });
  try {
    await queueRetry(videoPath, { overwrite: true });
    assert.deepEqual(
      backend.bodies.map(({ allow_unsafe }) => allow_unsafe),
      [undefined],
    );
  } finally {
    backend.close();
  }
});

test("a retry replays the attempt's device, compute type, format and advanced options", async () => {
  const backend = await startBackend();
  setSettings({
    transcription_enabled: "1",
    transcription_backend_url: backend.url,
    transcription_audio_only_upload: "0",
    transcription_device: "cpu",
  });
  try {
    await queueRetry(secondVideoPath, {
      postAction: "transcribe_only",
      outputFormat: "vtt",
      model: "large-v3",
      language: "auto",
      device: "cuda",
      computeType: "float16",
      advancedOptions: { beam_size: 8, speaker_diarization: true, bgm_separation: true },
    });
    assert.deepEqual(
      backend.bodies.map(({ model, device, compute_type, output_format, advanced_options }) => ({
        model,
        device,
        compute_type,
        output_format,
        advanced_options,
      })),
      [
        {
          model: "large-v3",
          device: "cuda",
          compute_type: "float16",
          output_format: "vtt",
          advanced_options: { beam_size: 8 },
        },
      ],
    );
  } finally {
    backend.close();
  }
});

test("a queued plan freezes recognition settings and resolves the live backend when run", async () => {
  const frozenVideo = path.join(mediaDir, "show", "Episode 03.mkv");
  fs.writeFileSync(frozenVideo, "video", "utf8");
  const backend = await startBackend();
  setSettings({
    transcription_enabled: "1",
    transcription_backend_url: "http://127.0.0.1:1",
    transcription_audio_only_upload: "0",
    transcription_model: "small",
    transcription_language: "en",
  });
  try {
    const [work] = transcriptionWork.store.enqueue([
      {
        kind: "file",
        input: frozenVideo,
        request: {},
      },
    ]);
    setSettings({
      transcription_backend_url: backend.url,
      transcription_model: "large-v3",
      transcription_language: "ja",
    });
    transcriptionWork.start();
    await transcriptionWork.idle();
    assert.equal(
      transcriptionWork.store.get(work.id)?.status,
      "succeeded",
      transcriptionWork.store.get(work.id)?.error,
    );
    assert.deepEqual(
      backend.bodies.map(({ model, language }) => ({ model, language })),
      [{ model: "small", language: "en" }],
    );
  } finally {
    backend.close();
  }
});

test("note export and translation both run, and restarts reuse the transcript, note and translation job", async (t) => {
  const video = path.join(mediaDir, "show", "Combined.mkv");
  const transcript = path.join(mediaDir, "show", "Combined.eng.srt");
  fs.writeFileSync(video, "video");
  const backend = await startBackend("1\n00:00:01,000 --> 00:00:02,000\nThe spoken line.\n");
  t.after(backend.close);
  scanStartsQueue.enabled = false;
  for (const task of getTasks()) deleteTask(task.id);
  createTask({ source_lang: "Automatic", target_lang: "French", lang_code: "fra", output_pattern: "{{name}}.fra.srt" });
  setSettings({
    transcription_enabled: "1",
    transcription_backend_url: backend.url,
    transcription_audio_only_upload: "0",
    transcription_language: "auto",
  });
  const request = { postAction: "transcribe_and_translate", exportNote: true };
  const id = await queueRetry(video, request);
  const item = transcriptionWork.store.get(id);
  assert.equal(item?.status, "succeeded", item?.error);
  assert.equal(item?.written?.path, transcript);
  const response = await fetch(`${appUrl}/api/transcribe/work/${id}/download?format=note`);
  assert.equal(response.status, 200);
  const note = await response.text();
  assert.match(note, /The spoken line/);
  const jobs = () =>
    getJobs()
      .filter((job) => job.srt_path === transcript)
      .map((job) => job.id);
  const queued = jobs();
  assert.equal(queued.length, 1);

  // Recover at both sides of the durable report of the transcript, then after
  // the note was saved. A replay after the scan must reuse its committed job.
  for (const step of ["written", "ready", "note"]) {
    const file = path.join(root, `interrupted-${step}.json`);
    const before = new WorkStore(file, createWorkPlan);
    const [run] = before.enqueue([{ kind: "file", input: video, request }]);
    before.update(run.id, {
      status: "running",
      written: item?.written,
      ...(step !== "written" && { outputPath: transcript, artifactReady: true }),
      ...(step === "note" && { note: "already saved" }),
    });
    const store = new WorkStore(file, createWorkPlan);
    assert.equal(store.recover(), 1);
    const runner = new WorkRunner(store);
    runner.start();
    await runner.idle();
    assert.equal(store.get(run.id)?.status, "succeeded", store.get(run.id)?.error);
    assert.equal(store.getNote(run.id), step === "note" ? "already saved" : note);
    assert.deepEqual(jobs(), queued);
    assert.equal(backend.bodies.length, 1);
  }
});
