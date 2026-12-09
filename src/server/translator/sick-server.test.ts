import "../scratch-state.fixtures.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedConnection } from "../connections.js";
import { translateFile, type TranslateFileOptions } from "./engine.js";
import { streamable } from "./streaming-chat-fixture.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

function useSubtitle(t: TestContext, texts: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-sick-server-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srtPath = path.join(dir, "Episode 01.srt");
  const srt = texts.map((text, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i},500\n${text}\n`).join("\n");
  fs.writeFileSync(srtPath, srt, "utf8");
  return { srtPath, outputPath: path.join(dir, "Episode 01.fre.srt") };
}

const cueTexts = (filePath: string) =>
  fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split(/\n\n+/)
    .map((cue) => cue.split("\n").slice(2).join("\n").trim());

/** Serves `reply` as a streaming server would to requests that ask for a stream. */
function streamed(reply: (url: string, init?: RequestInit) => Promise<Response>) {
  const stream = streamable(((input: string, init?: RequestInit) => reply(input, init)) as typeof fetch);
  return (url: string, init?: RequestInit) => stream(url, init);
}

function useFetch(t: TestContext, reply: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    reply(String(input instanceof Request ? input.url : input), init)) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

function options(
  files: { srtPath: string; outputPath: string },
  connection: ResolvedConnection,
  overrides: Partial<TranslateFileOptions> = {},
): TranslateFileOptions {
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
    requestTimeoutMs: 10_000,
    disableToolCalls: true,
    connections: [connection],
    llmMode: "single",
    savedAnalysis: "A short scene.",
    ...overrides,
  };
}

const cloud = (provider: ResolvedConnection["provider"]): ResolvedConnection => ({
  id: "cloud",
  label: "Cloud",
  provider,
  apiKey: "sk-test",
  apiHost: "",
  model: "model-test",
});

const LOCAL: ResolvedConnection = {
  id: "serenity",
  label: "Serenity",
  apiKey: "",
  apiHost: "http://serenity.test/v1",
  model: "m",
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const openAiEvents = (frames: object[]) =>
  new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

const responseCreated = { type: "response.created", response: { id: "r", created_at: 0, model: "model-test" } };

const cloudFailures: {
  provider: ResolvedConnection["provider"];
  name: string;
  reply: () => Response;
  error: RegExp;
}[] = [
  {
    provider: "openai",
    name: "an OpenAI 400 for a parameter the model does not support",
    reply: () =>
      json(400, {
        error: {
          message: "Unsupported parameter: 'temperature' is not supported with this model.",
          type: "invalid_request_error",
          param: "temperature",
          code: "unsupported_parameter",
        },
      }),
    error: /Unsupported parameter/,
  },
  {
    provider: "anthropic",
    name: "an Anthropic 400 for a credit balance too low",
    reply: () =>
      json(400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Your credit balance is too low to access the Anthropic API.",
        },
      }),
    error: /credit balance is too low/,
  },
  {
    provider: "gemini",
    name: "a Gemini 400 for a key that is not valid",
    reply: () =>
      json(400, {
        error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" },
      }),
    error: /API key not valid/,
  },
  {
    provider: "gemini",
    name: "a Gemini reply that ends with finish reason OTHER and no text",
    reply: () =>
      new Response(
        `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "OTHER" }] })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    error: /finish reason "other"/,
  },
  {
    provider: "openai",
    name: "an OpenAI response that fails with no error",
    reply: () => openAiEvents([responseCreated, { type: "response.failed", sequence_number: 1, response: {} }]),
    error: /single-line translation/,
  },
  {
    provider: "openai",
    name: "an OpenAI response cut off at its output limit",
    reply: () =>
      openAiEvents([
        responseCreated,
        { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } },
      ]),
    error: /cut off at the output limit/,
  },
];

for (const failure of cloudFailures) {
  test(`${failure.name} on every request fails the file instead of saving its source text`, async (t) => {
    const files = useSubtitle(t, ["cue 1", "cue 2"]);
    useFetch(t, failure.reply);

    await assert.rejects(translateFile(options(files, cloud(failure.provider))), failure.error);
    assert.equal(fs.existsSync(files.outputPath), false, "no output file holds the source text");
  });
}

/** The line a single-line request asks for, or the lines of a chunk request. */
function requestedLines(init?: RequestInit): { lines: string[]; single: boolean } {
  const body = JSON.parse(String(init?.body ?? "{}"));
  const user = String(body.messages?.find((m: { role: string }) => m.role === "user")?.content ?? "");
  const payload: unknown = JSON.parse(user.slice(user.lastIndexOf("\n\n") + 2));
  return Array.isArray(payload) ? { lines: payload, single: false } : { lines: [String(payload)], single: true };
}

function completion(content: string, finishReason = "stop"): Response {
  return json(200, {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
  });
}

const translated = ({ lines, single }: { lines: string[]; single: boolean }) =>
  completion(single ? `T ${lines[0]}` : JSON.stringify(lines.map((line) => `T ${line}`)));

test("a line a content filter blocks keeps its source text while the connection translates the others", async (t) => {
  const files = useSubtitle(t, ["cue 1", "cue 2", "cue 3"]);
  useFetch(
    t,
    streamed(async (url, init) => {
      if (url.endsWith("/models")) return json(200, { data: [] });
      const request = requestedLines(init);
      return request.lines.includes("cue 2") ? completion("", "content_filter") : translated(request);
    }),
  );

  const report = await translateFile(options(files, LOCAL, { chunkSize: 1 }));

  assert.deepEqual(cueTexts(files.outputPath), ["T cue 1", "cue 2", "T cue 3"]);
  assert.deepEqual(report, { keptSource: 1, untranslated: 0 });
});

const TICK_MS = 100;

/** Moves the mocked clock until `work` settles, and returns the clock reading of each single-line request. */
async function useMockedClock(
  t: TestContext,
  work: () => Promise<unknown>,
  reply: (single: boolean, now: number) => Response | null,
) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const singleLineAt: number[] = [];
  useFetch(
    t,
    streamed(async (url, init) => {
      if (url.endsWith("/models")) return json(200, { data: [] });
      const request = requestedLines(init);
      if (request.single) singleLineAt.push(now);
      return reply(request.single, now) ?? translated(request);
    }),
  );
  let settled = false;
  const result = work().finally(() => {
    settled = true;
  });
  result.catch(() => {});
  for (let elapsed = 0; elapsed < 5 * 60_000 && !settled; elapsed += TICK_MS) {
    t.mock.timers.tick(TICK_MS);
    now += TICK_MS;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { result, singleLineAt };
}

const gaps = (times: number[]) => times.slice(1).map((at, i) => at - times[i]);

const badRequest = () => json(400, { error: { message: "bad request" } });

/** A chunk request fails, so each line goes alone; its first request starts a spell of `status` answers `forMs` long. */
function busyLines(status: number, forMs: number, retryAfterS?: number) {
  let busyUntil: number | undefined;
  return (single: boolean, now: number) => {
    if (!single) return badRequest();
    busyUntil ??= now + forMs;
    if (now >= busyUntil) return null;
    const headers: Record<string, string> = retryAfterS === undefined ? {} : { "retry-after": String(retryAfterS) };
    return json(status, { error: { message: status === 429 ? "Rate limit reached" : "Loading model" } }, headers);
  };
}

for (const seconds of [4, 20]) {
  test(`a line rate limited for ${seconds} s is asked again after its Retry-After of ${seconds} s, and translated`, async (t) => {
    const files = useSubtitle(t, ["cue 1"]);
    const { result, singleLineAt } = await useMockedClock(
      t,
      () => translateFile(options(files, LOCAL)),
      busyLines(429, seconds * 1000, seconds),
    );

    await result;
    assert.deepEqual(cueTexts(files.outputPath), ["T cue 1"]);
    assert.deepEqual(gaps(singleLineAt), [seconds * 1000]);
  });
}

test("a line answered 503 while the model loads is asked again a second later, and translated", async (t) => {
  const files = useSubtitle(t, ["cue 1"]);
  const { result, singleLineAt } = await useMockedClock(
    t,
    () => translateFile(options(files, LOCAL)),
    busyLines(503, 500),
  );

  await result;
  assert.deepEqual(cueTexts(files.outputPath), ["T cue 1"]);
  assert.deepEqual(gaps(singleLineAt), [1000]);
});

test("a line whose Retry-After is longer than 30 s is not waited for, and fails the file", async (t) => {
  const files = useSubtitle(t, ["cue 1"]);
  const { result, singleLineAt } = await useMockedClock(
    t,
    () => translateFile(options(files, LOCAL)),
    busyLines(429, 45_000, 45),
  );

  await assert.rejects(result, /Rate limit reached/);
  assert.ok(
    gaps(singleLineAt).every((gap) => gap < 30_000),
    `no request waited out the Retry-After: ${singleLineAt}`,
  );
  assert.equal(fs.existsSync(files.outputPath), false);
});

test("a server that turns down every request after translating a line of the sweep fails the file", async (t) => {
  const files = useSubtitle(t, ["cue 1", "cue 2", "cue 3", "cue 4", "cue 5", "cue 6", "cue 7"]);
  const askedOnce = new Set<string>();
  let creditSpent = false;
  useFetch(
    t,
    streamed(async (url, init) => {
      if (url.endsWith("/models")) return json(200, { data: [] });
      if (creditSpent) return json(400, { error: { message: "Your credit balance is too low to access the API." } });
      const request = requestedLines(init);
      if (!request.single) return json(500, { error: { message: "fake 500" } });
      const [line] = request.lines;
      if (["cue 2", "cue 4", "cue 6"].includes(line) && !askedOnce.has(line)) {
        askedOnce.add(line);
        return json(500, { error: { message: "fake 500" } });
      }
      if (line === "cue 2") creditSpent = true;
      return translated(request);
    }),
  );

  await assert.rejects(translateFile(options(files, LOCAL)), /credit balance is too low/);
  assert.equal(fs.existsSync(files.outputPath), false, "no output file holds the source text");
});

/** A connection that declines `declined` with a content filter's 400 every time, and translates every other line; chunks fail with a 500. */
function useFilter(t: TestContext, declined: string[]): { canaries: () => number } {
  let canaries = 0;
  useFetch(
    t,
    streamed(async (url, init) => {
      if (url.endsWith("/models")) return json(200, { data: [] });
      const request = requestedLines(init);
      if (!request.single) return json(500, { error: { message: "fake 500" } });
      if (request.lines[0] === "Good morning.") canaries += 1;
      if (declined.includes(request.lines[0])) return json(400, { error: { message: "blocked by a content filter" } });
      return translated(request);
    }),
  );
  return { canaries: () => canaries };
}

test("every line a content filter blocks keeps its source text, however many there are, each after a canary", async (t) => {
  const lines = ["cue 1", "cue 2", "cue 3", "cue 4", "cue 5", "cue 6", "cue 7", "cue 8", "cue 9"];
  const files = useSubtitle(t, lines);
  const filter = useFilter(t, ["cue 2", "cue 4", "cue 6", "cue 8"]);

  const report = await translateFile(options(files, LOCAL));

  assert.deepEqual(cueTexts(files.outputPath), [
    "T cue 1",
    "cue 2",
    "T cue 3",
    "cue 4",
    "T cue 5",
    "cue 6",
    "T cue 7",
    "cue 8",
    "T cue 9",
  ]);
  assert.deepEqual(report, { keptSource: 4, untranslated: 0 });
  assert.equal(filter.canaries(), 4);
});

test("a line turned down in a burst of 400s fails the file when the canary right after it is turned down too", async (t) => {
  const files = useSubtitle(t, ["cue 1", "cue 2", "cue 3", "cue 4", "cue 5", "cue 6", "cue 7"]);
  const askedOnce = new Set<string>();
  let sweepRequests = 0;
  useFetch(
    t,
    streamed(async (url, init) => {
      if (url.endsWith("/models")) return json(200, { data: [] });
      const request = requestedLines(init);
      if (!request.single) return json(500, { error: { message: "fake 500" } });
      const [line] = request.lines;
      if (askedOnce.has(line) || line === "Good morning.") {
        sweepRequests += 1;
        if (sweepRequests <= 2) return json(400, { error: { message: "fake 400" } });
      }
      if (["cue 2", "cue 4", "cue 6"].includes(line) && !askedOnce.has(line)) {
        askedOnce.add(line);
        return json(500, { error: { message: "fake 500" } });
      }
      return translated(request);
    }),
  );

  await assert.rejects(translateFile(options(files, LOCAL)), /fake 400/);
  assert.equal(fs.existsSync(files.outputPath), false, "no output file holds the source text");
});
