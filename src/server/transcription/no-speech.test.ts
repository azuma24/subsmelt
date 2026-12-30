import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

// config.ts and transcription-history.ts read these at import, so point them at a scratch folder first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-no-speech-"));
const mediaDir = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = mediaDir;
fs.mkdirSync(path.join(mediaDir, "show"), { recursive: true });
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });

const { getAllSettings } = await import("../config.js");
const { runTranscriptionAttempt } = await import("./runtime.js");
const { noSpeechVideos, transcriptionHistory } = await import("../transcription-history.js");

type Reply = { content?: string; segments: number };

/** A backend that answers every upload with `reply`. */
async function backend(reply: () => Reply) {
  const server = http.createServer(async (req, res) => {
    if (req.url === "/health") return res.end(JSON.stringify({ ok: true }));
    for await (const _ of req) {
      /* drain the upload */
    }
    const { content, segments } = reply();
    const result = { type: "result", ok: true, content, language: "en", segments };
    res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(`${JSON.stringify(result)}\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function settingsFor(url: string): Record<string, string> {
  return {
    ...getAllSettings(),
    transcription_enabled: "1",
    transcription_backend_url: url,
    transcription_audio_only_upload: "0",
    transcription_language: "auto",
  };
}

function video(name: string): string {
  const videoPath = path.join(mediaDir, "show", `${name}.mkv`);
  fs.writeFileSync(videoPath, "video");
  return videoPath;
}

async function noSpeechRun(videoPath: string, settings: Record<string, string>) {
  let caught: unknown;
  await runTranscriptionAttempt({ videoPath, postAction: "transcribe_and_translate", settings }).catch((error) => {
    caught = error;
  });
  assert.ok(caught instanceof Error, "the run must fail");
  assert.equal(caught.message, "No speech found");
  const [attempt] = transcriptionHistory.listRecent(1);
  assert.equal(attempt.inputPath, videoPath);
  assert.equal(attempt.status, "failed");
  assert.equal(attempt.errorSummary, "No speech found");
  assert.equal(noSpeechVideos.has(videoPath), true, "scans skip it from now on");
}

test("empty content is no speech and writes no file", async () => {
  const videoPath = video("Quiet");
  await noSpeechRun(videoPath, settingsFor(await backend(() => ({ content: "", segments: 0 }))));
  assert.deepEqual(
    fs.readdirSync(path.join(mediaDir, "show")).filter((name) => name.startsWith("Quiet.") && name !== "Quiet.mkv"),
    [],
  );
});

test("a later run that finds speech takes the video off the no-speech list", async () => {
  const videoPath = video("Later");
  let reply: Reply = { content: "", segments: 0 };
  const settings = settingsFor(await backend(() => reply));
  await noSpeechRun(videoPath, settings);

  reply = { content: "1\n00:00:01,000 --> 00:00:02,000\nhello\n", segments: 1 };
  const run = await runTranscriptionAttempt({ videoPath, postAction: "transcribe_only", settings });
  assert.equal(transcriptionHistory.get(run.attemptId)?.status, "succeeded");
  assert.equal(noSpeechVideos.has(videoPath), false);
});

test("a silent video replaced on disk is transcribed again by scans", () => {
  const videoPath = video("Replaced");
  noSpeechVideos.mark(videoPath);
  assert.equal(noSpeechVideos.has(videoPath), true);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(videoPath, later, later);
  assert.equal(noSpeechVideos.has(videoPath), false);
});
