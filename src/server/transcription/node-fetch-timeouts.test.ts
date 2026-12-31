import "../scratch-state.fixtures.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { Agent, setGlobalDispatcher } from "undici";
import { transcribeWithBackendUpload, transcribeWithBackendUploadStreaming } from "../transcription-client.js";
import type { BackendTranscriptionRequest, TranscribeStreamingOptions } from "./types.js";

// Node's fetch gives up after 300 s without headers or between body chunks.
// These 1 ms stand-ins fire within about a second, so a backend that waits
// 1.5 s is past Node's limits and still well inside the run's timeout.
setGlobalDispatcher(new Agent({ headersTimeout: 1, bodyTimeout: 1 }));
const BACKEND_WAIT_MS = 1500;
const TIMEOUT_S = 5;
const SHORT_TIMEOUT_S = 0.3;
const CANCEL_AFTER_MS = 300;

type Backend = "answers late" | "never answers" | "goes quiet" | "fails and goes quiet";
let backend: Backend = "answers late";

const RESULT = { ok: true, content: "x", language: "en", segments: 1 };

const server = http.createServer((req, res) => {
  req.resume();
  if (backend === "never answers") return;
  if (backend === "fails and goes quiet") {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.write('{"detail":');
    return;
  }
  const streamed = req.url?.endsWith("/stream") ?? false;
  if (streamed) {
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write(`${JSON.stringify({ type: "progress", pct: 1, processedSeconds: 1, totalSeconds: 3600 })}\n`);
  }
  if (backend === "goes quiet") return;
  const timer = setTimeout(() => {
    if (streamed) res.end(`${JSON.stringify({ type: "result", ...RESULT })}\n`);
    else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(RESULT));
  }, BACKEND_WAIT_MS);
  res.on("close", () => clearTimeout(timer));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  server.closeAllConnections();
  server.close();
});

const media = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-node-timeouts-")), "a.mkv");
fs.writeFileSync(media, "video");
const request: BackendTranscriptionRequest = {
  output_format: "srt",
  model: "small",
  language: "en",
  device: "cpu",
  compute_type: "int8",
  use_vad: true,
  post_action: "transcribe_only",
};

type Run = (options: TranscribeStreamingOptions) => Promise<{ content?: string }>;

const streamed: Array<[string, Run]> = [
  ["upload stream", (options) => transcribeWithBackendUploadStreaming(backendUrl, request, media, options)],
];
const whole: Array<[string, Run]> = [
  ["upload", (options) => transcribeWithBackendUpload(backendUrl, request, media, options)],
];

for (const [name, run] of [...streamed, ...whole]) {
  test(`${name}: a backend silent past Node's own limits but inside the timeout is waited for`, async () => {
    backend = "answers late";
    const result = await run({ timeoutSeconds: TIMEOUT_S });
    assert.equal(result.content, "x");
  });

  test(`${name}: a backend that never answers still stops at the timeout`, { timeout: 5000 }, async () => {
    backend = "never answers";
    await assert.rejects(run({ timeoutSeconds: SHORT_TIMEOUT_S }), /timed out after/);
  });
}

for (const [name, run] of streamed) {
  test(`${name}: a backend that goes quiet mid-run still stops at the timeout`, { timeout: 5000 }, async () => {
    backend = "goes quiet";
    await assert.rejects(run({ timeoutSeconds: SHORT_TIMEOUT_S }), /timed out after .*without progress/);
  });
}

for (const [name, run] of streamed) {
  test(`${name}: an error answer whose body stalls still stops at the timeout`, { timeout: 5000 }, async () => {
    backend = "fails and goes quiet";
    await assert.rejects(run({ timeoutSeconds: SHORT_TIMEOUT_S }), /timed out after/);
  });

  test(`${name}: an error answer whose body stalls ends on cancel`, { timeout: 5000 }, async () => {
    backend = "fails and goes quiet";
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), CANCEL_AFTER_MS);
    await assert.rejects(run({ timeoutSeconds: TIMEOUT_S, signal: cancel.signal }), /Transcription cancelled/);
  });
}
