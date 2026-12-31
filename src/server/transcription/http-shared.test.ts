import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { StreamingUnsupportedError, postTranscriptionStream } from "./http-shared.js";

interface Scripted {
  status: number;
  body: string;
}

let scripted: Scripted = { status: 200, body: "" };

const server = http.createServer((req, res) => {
  req.resume();
  res.writeHead(scripted.status, { "Content-Type": "application/x-ndjson" });
  res.end(scripted.body);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/transcribe/stream`;
after(() => {
  server.closeAllConnections();
  server.close();
});

function post(): Promise<unknown> {
  return postTranscriptionStream(url, { headers: {}, body: "{}" }, "Transcription", { timeoutSeconds: 2 });
}

async function rejection(): Promise<Error & { backendStatus?: number }> {
  try {
    await post();
  } catch (error: unknown) {
    return error as Error & { backendStatus?: number };
  }
  throw new Error("resolved");
}

test("live text ignores empty, oversized, malformed and late segments without changing the final result", async () => {
  const preview = { type: "segment", start: 0, end: 1.5, text: "  Bonjour  " };
  const result = { ok: true, content: "Salut", language: "fr", segments: 1 };
  scripted = {
    status: 200,
    body: [
      { ...preview, start: -1 },
      { ...preview, end: 0 },
      { ...preview, end: "1" },
      { ...preview, text: " <i>&nbsp;</i> " },
      { ...preview, text: "x".repeat(4097) },
      preview,
      { type: "result", ...result },
      { ...preview, text: "Too late" },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n"),
  };
  const segments: unknown[] = [];
  const final = await postTranscriptionStream(url, { headers: {}, body: "{}" }, "Transcription", {
    onSegment: (segment) => segments.push(segment),
  });
  assert.deepEqual(segments, [{ start: 0, end: 1.5, text: "Bonjour" }]);
  assert.deepEqual(final, result);
});

test("a partial transcript cannot substitute for the final result", async () => {
  scripted = { status: 200, body: JSON.stringify({ type: "segment", start: 0, end: 1, text: "preview" }) };
  await assert.rejects(post(), /ended without a result/);
});

test("an error line's status is carried as the backend status", async () => {
  scripted = {
    status: 200,
    body: `${JSON.stringify({ type: "error", error: "Language xx is not supported", code: "language_not_supported", status: 400 })}\n`,
  };
  const error = await rejection();
  assert.equal(error.message, "Language xx is not supported");
  assert.equal(error.backendStatus, 400);
});

test("an error line from an older backend without a status reads as 500", async () => {
  scripted = { status: 200, body: `${JSON.stringify({ type: "error", error: "decoder exploded" })}\n` };
  const error = await rejection();
  assert.equal(error.message, "decoder exploded");
  assert.equal(error.backendStatus, 500);
});

test("an error line with an empty message is still a failure, not a missing result", async () => {
  scripted = { status: 200, body: `${JSON.stringify({ type: "error", error: "" })}\n` };
  const error = await rejection();
  assert.equal(error.message, "Transcription failed");
  assert.equal(error.backendStatus, 500);
});

test("a 404 with no error code means the route is missing", async () => {
  scripted = { status: 404, body: JSON.stringify({ detail: "Not Found" }) };
  await assert.rejects(post(), StreamingUnsupportedError);
});

test("a 404 that carries an error code is the backend's answer, not a missing route", async () => {
  scripted = {
    status: 404,
    body: JSON.stringify({ detail: { code: "input_missing", message: "Input media file does not exist" } }),
  };
  const error = await rejection();
  assert.ok(!(error instanceof StreamingUnsupportedError));
  assert.equal(error.message, "Input media file does not exist");
  assert.equal(error.backendStatus, 404);
});
