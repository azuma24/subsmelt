import "../scratch-state.fixtures.js";
import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { transcribeWithBackendUploadStreaming } from "../transcription-client.js";
import type { BackendTranscriptionRequest, TranscribeStreamingOptions } from "./types.js";

const LINE_EVERY_MS = 40;
const IDLE_TIMEOUT_S = 0.2;
const IDLE_TIMEOUT_MS = IDLE_TIMEOUT_S * 1000;

interface Script {
  /** Progress lines to send before the result. */
  lines: number;
  /** Stops sending after this many lines and never answers. */
  stallAfter?: number;
  /** The media length the progress lines report. */
  totalSeconds?: number;
}

// One mocked clock for the whole file: the HTTP client keeps timers between requests, and a timer from one test
// cleared under another test's clock would clear that test's timer instead.
mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });

let script: Script = { lines: 0 };
/** What the backend has done in the current test. */
let backend = { requests: 0, progressSent: 0, answered: false, closed: false };

const server = http.createServer((req, res) => {
  backend.requests += 1;
  req.resume();
  res.writeHead(200, { "Content-Type": "application/x-ndjson" });
  let sent = 0;
  const timer = setInterval(() => {
    if (script.stallAfter !== undefined && sent >= script.stallAfter) return;
    if (sent >= script.lines) {
      clearInterval(timer);
      backend.answered = true;
      res.end(`${JSON.stringify({ type: "result", ok: true, content: "x", language: "en", segments: 1 })}\n`);
      return;
    }
    sent += 1;
    backend.progressSent += 1;
    const totalSeconds = script.totalSeconds ?? 3600;
    res.write(`${JSON.stringify({ type: "progress", pct: sent, processedSeconds: sent, totalSeconds })}\n`);
  }, LINE_EVERY_MS);
  res.on("close", () => {
    clearInterval(timer);
    backend.closed = true;
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  server.closeAllConnections();
  server.close();
});

const media = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-stream-timeout-")), "a.mkv");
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

/** Lets pending callbacks and real I/O run while the mocked clock stands still, until `done` holds. */
async function until(done: () => boolean, what: string) {
  const giveUpAt = performance.now() + 30_000;
  do {
    if (performance.now() > giveUpAt) throw new Error(`gave up waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  } while (!done());
}

/**
 * Runs a transcription on a mocked clock that moves one line interval at a time, and only after every line the
 * backend sent has reached the client, so a busy machine cannot stretch the gaps the timeout measures. Returns how
 * the run ended and the clock reading then.
 */
async function onMockedClock(run: (options: TranscribeStreamingOptions) => Promise<unknown>) {
  backend = { requests: 0, progressSent: 0, answered: false, closed: false };
  let received = 0;
  let settled = false;
  const outcome = run({
    timeoutSeconds: IDLE_TIMEOUT_S,
    onProgress: () => {
      received += 1;
    },
  })
    .then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    )
    .finally(() => {
      settled = true;
    });
  await until(() => backend.requests === 1, "the request to reach the backend");
  let clockMs = 0;
  while (!settled) {
    assert.ok(clockMs < 10_000, "the run settles within 10 s on the mocked clock");
    mock.timers.tick(LINE_EVERY_MS);
    clockMs += LINE_EVERY_MS;
    await until(
      () => settled || (!backend.answered && received === backend.progressSent),
      "the backend's lines to reach the client",
    );
  }
  await until(() => backend.closed, "the backend to see the request end");
  return { ...(await outcome), clockMs };
}

const transports: Array<[string, (options: TranscribeStreamingOptions) => Promise<unknown>]> = [
  ["upload", (options) => transcribeWithBackendUploadStreaming(backendUrl, request, media, options)],
];

for (const [name, run] of transports) {
  test(`${name}: a run that keeps reporting progress outlives the timeout`, async () => {
    // 15 lines, 40 ms apart: 600 ms in all, three times the 200 ms timeout.
    script = { lines: 15 };
    const { value, error, clockMs } = await onMockedClock(run);
    assert.equal(error, undefined);
    assert.equal((value as { content?: string }).content, "x");
    assert.ok(clockMs >= 3 * IDLE_TIMEOUT_MS, `the run lasted ${clockMs} ms`);
  });

  test(`${name}: a run that goes quiet times out`, async () => {
    script = { lines: 15, stallAfter: 2 };
    const { error, clockMs } = await onMockedClock(run);
    assert.match(String(error), /timed out .*without progress/);
    assert.equal(clockMs, 2 * LINE_EVERY_MS + IDLE_TIMEOUT_MS);
  });

  test(`${name}: a run still reporting progress stops at the ceiling set by the media length`, async () => {
    // A 0.01 s video gets a ceiling of the timeout plus ten times its length: 300 ms.
    const ceilingMs = IDLE_TIMEOUT_MS + 100;
    script = { lines: 50, totalSeconds: 0.01 };
    const { error, clockMs } = await onMockedClock(run);
    assert.match(String(error), /timed out/);
    assert.doesNotMatch(String(error), /without progress/);
    assert.ok(clockMs >= ceilingMs && clockMs < ceilingMs + LINE_EVERY_MS, `stopped at ${clockMs} ms`);
  });
}
