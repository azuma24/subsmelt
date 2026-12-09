import "../scratch-state.fixtures.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { translateFile, type TranslateFileOptions } from "./engine.js";
import { HALVING_MISFITS_PER_FILE, MIN_HALVED_CHUNK_LINES } from "./fallback-policy.js";
import { streamable } from "./streaming-chat-fixture.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

interface Sent {
  single: boolean;
  lines: string[];
}

function completion(content: string, finishReason = "stop"): Response {
  const body = {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

const translated = ({ single, lines }: Sent) =>
  completion(single ? `T ${lines[0]}` : JSON.stringify(lines.map((line) => `T ${line}`)));

const prose = () => completion("Sure! Here are the subtitles you asked for, translated with care.");

const serverError = () => new Response('{"error":{"message":"server error"}}', { status: 500 });

function useLlm(t: TestContext, reply: (sent: Sent) => Response): Sent[] {
  const sent: Sent[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).endsWith("/models")) return new Response("{}");
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
    const user = String(body.messages.find((m) => m.role === "user")?.content ?? "");
    const payload: unknown = JSON.parse(user.slice(user.lastIndexOf("\n\n") + 2));
    const request = Array.isArray(payload)
      ? { single: false, lines: payload as string[] }
      : { single: true, lines: [String(payload)] };
    sent.push(request);
    return reply(request);
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return sent;
}

const LINES = Array.from({ length: 20 }, (_, i) => `cue ${i + 1}`);

function useSubtitle(t: TestContext, lines = LINES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-chunk-halving-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srtPath = path.join(dir, "Episode 01.srt");
  const time = (i: number) => `00:00:${String(i).padStart(2, "0")}`;
  const srt = lines.map((text, i) => `${i + 1}\n${time(i)},000 --> ${time(i)},500\n${text}\n`).join("\n");
  fs.writeFileSync(srtPath, srt, "utf8");
  return { srtPath, outputPath: path.join(dir, "Episode 01.fre.srt") };
}

const cueTexts = (filePath: string) =>
  fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split(/\n\n+/)
    .map((cue) => cue.split("\n").slice(2).join("\n").trim());

function options(files: { srtPath: string; outputPath: string }): TranslateFileOptions {
  return {
    srtPath: files.srtPath,
    outputPath: files.outputPath,
    prompt: "Translate into {{lang}}.\n{{additional}}",
    lang: "French",
    additional: "",
    temperature: 0.3,
    chunkSize: 20,
    contextSize: 0,
    parallelChunks: 1,
    requestTimeoutMs: 5_000,
    disableToolCalls: true,
    connections: [{ id: "serenity", label: "Serenity", apiKey: "", apiHost: "http://serenity.test/v1", model: "m" }],
    llmMode: "single",
    savedAnalysis: "A short scene.",
  };
}

const chunkSizes = (sent: Sent[]) => sent.filter((request) => !request.single).map((request) => request.lines.length);
const singleLines = (sent: Sent[]) => sent.filter((request) => request.single).map((request) => request.lines[0]);

test("a 20-line chunk the model cannot return as valid JSON is sent again as two 10-line chunks", async (t) => {
  const files = useSubtitle(t);
  const sent = useLlm(t, (request) => (!request.single && request.lines.length > 10 ? prose() : translated(request)));

  await translateFile(options(files));

  assert.deepEqual(chunkSizes(sent), [20, 20, 10, 10]);
  assert.deepEqual(singleLines(sent), []);
  assert.deepEqual(
    cueTexts(files.outputPath),
    LINES.map((line) => `T ${line}`),
  );
});

test("a chunk the model never answers as JSON is halved down to the minimum size, then goes line by line", async (t) => {
  const files = useSubtitle(t);
  const sent = useLlm(t, (request) => (request.single ? translated(request) : prose()));

  await translateFile(options(files));

  assert.ok(
    chunkSizes(sent).every((size) => size >= MIN_HALVED_CHUNK_LINES),
    `no chunk request is smaller than ${MIN_HALVED_CHUNK_LINES} lines: ${chunkSizes(sent)}`,
  );
  assert.ok(chunkSizes(sent).includes(MIN_HALVED_CHUNK_LINES), `pieces reach the minimum: ${chunkSizes(sent)}`);
  assert.deepEqual(singleLines(sent), LINES);
  assert.deepEqual(
    cueTexts(files.outputPath),
    LINES.map((line) => `T ${line}`),
  );
});

test(`once ${HALVING_MISFITS_PER_FILE} minimum-size pieces of a file have not fit, its later chunks go line by line without halving`, async (t) => {
  const lines = Array.from({ length: 60 }, (_, i) => `cue ${i + 1}`);
  const files = useSubtitle(t, lines);
  const sent = useLlm(t, (request) => (request.single ? translated(request) : prose()));

  await translateFile(options(files));

  const minimumPieces = new Set(
    sent.filter((r) => !r.single && r.lines.length === MIN_HALVED_CHUNK_LINES).map((r) => r.lines[0]),
  );
  assert.ok(minimumPieces.has("cue 1"), "the first chunk is still halved down to the minimum");
  const laterStarts = sent.filter((r) => !r.single && r.lines[0] !== "cue 1").map((r) => r.lines[0]);
  assert.deepEqual(
    [...new Set(laterStarts)].filter((start) => !["cue 6", "cue 21", "cue 41"].includes(start)),
    [],
    `later chunks are sent whole, from their first line, and not in pieces: ${laterStarts}`,
  );
  assert.deepEqual(singleLines(sent), lines);
});

const serverFailures: { name: string; reply: () => Response }[] = [
  { name: "a server error", reply: serverError },
  { name: "a reply with no text that the server ended for a reason of its own", reply: () => completion("", "abort") },
];

for (const failure of serverFailures) {
  test(`a chunk that fails with ${failure.name} goes line by line, not in halves`, async (t) => {
    const files = useSubtitle(t);
    const sent = useLlm(t, (request) => (request.single ? translated(request) : failure.reply()));

    await translateFile(options(files));

    assert.ok(
      chunkSizes(sent).every((size) => size === 20),
      `every chunk request asks for all 20 lines: ${chunkSizes(sent)}`,
    );
    assert.deepEqual(singleLines(sent), LINES);
  });
}
