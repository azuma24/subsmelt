import "../scratch-state.fixtures.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { translateFile } from "./engine.js";
import type { ResolvedConnection } from "../connections.js";
import { streamable } from "./streaming-chat-fixture.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

type RequestKind = "analysis" | "chunk" | "single" | "refine";
interface SentRequest {
  kind: RequestKind;
  temperature: number;
}
interface ChatMessage {
  role: string;
  content: unknown;
}

function chatCompletion(content: string): Response {
  const body = {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "test-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function kindOf(messages: ChatMessage[]): RequestKind {
  const system = String(messages.find((m) => m.role === "system")?.content ?? "");
  const user = String(messages.find((m) => m.role === "user")?.content ?? "");
  if (system.includes("subtitle content analyst")) return "analysis";
  if (user.startsWith("Refine the 'draft'")) return "refine";
  return user.includes("[") ? "chunk" : "single";
}

function linesOf(messages: ChatMessage[]): string[] {
  const user = String(messages.find((m) => m.role === "user")?.content ?? "");
  return JSON.parse(user.slice(user.lastIndexOf("["))) as string[];
}

/** Serves every request, answering a chunk with `chunkReply`, and returns what each request asked for. */
async function translateWith(
  t: TestContext,
  connection: ResolvedConnection,
  opts: { temperature: number; refinePass?: boolean; chunkReply?: (lines: string[], attempt: number) => Response },
): Promise<SentRequest[]> {
  // The chunk pass adds jitter of (random - 0.5) * 0.1; at 0.5 there is none.
  t.mock.method(Math, "random", () => 0.5);
  const sent: SentRequest[] = [];
  let chunkAttempts = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/models")) return new Response("{}", { status: 200 });
    const body = JSON.parse(String(init?.body)) as { messages: ChatMessage[]; temperature: number };
    const kind = kindOf(body.messages);
    sent.push({ kind, temperature: body.temperature });
    if (kind === "analysis") return chatCompletion("Summary.");
    if (kind === "single") return chatCompletion("T line");
    const lines = linesOf(body.messages);
    if (kind === "refine") return chatCompletion(JSON.stringify(lines.map(() => "R line")));
    chunkAttempts += 1;
    return opts.chunkReply?.(lines, chunkAttempts) ?? chatCompletion(JSON.stringify(lines.map((l) => `T ${l}`)));
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-conn-temperature-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srtPath = path.join(dir, "Episode 01.srt");
  const srt = Array.from({ length: 4 }, (_, i) => `${i + 1}\n00:00:01,000 --> 00:00:01,500\ncue ${i + 1}\n`).join("\n");
  fs.writeFileSync(srtPath, srt, "utf8");

  await translateFile({
    srtPath,
    outputPath: path.join(dir, "Episode 01.chi.srt"),
    prompt: "Translate.",
    lang: "Chinese",
    additional: "",
    temperature: opts.temperature,
    contextSize: 0,
    requestTimeoutMs: 5_000,
    disableToolCalls: true,
    chunkSize: 4,
    parallelChunks: 1,
    refinePass: opts.refinePass,
    connections: [connection],
    llmMode: "single",
  });
  return sent;
}

const temperaturesOf = (sent: SentRequest[], kind: RequestKind) =>
  sent.filter((request) => request.kind === kind).map((request) => request.temperature);

const SERENITY: ResolvedConnection = {
  id: "serenity",
  label: "Serenity",
  apiKey: "",
  apiHost: "http://10.0.0.1:1234/v1",
  model: "m",
};

test("a connection with its own temperature sends it on chunk and refine requests, not the global one", async (t) => {
  const sent = await translateWith(t, { ...SERENITY, temperature: 1 }, { temperature: 0.3, refinePass: true });

  assert.deepEqual(temperaturesOf(sent, "chunk"), [1]);
  assert.deepEqual(temperaturesOf(sent, "refine"), [1]);
  assert.deepEqual(temperaturesOf(sent, "analysis"), [0.3], "context analysis keeps its fixed temperature");
});

test("a connection without its own temperature sends the global one", async (t) => {
  const sent = await translateWith(t, SERENITY, { temperature: 0.7, refinePass: true });

  assert.deepEqual(temperaturesOf(sent, "chunk"), [0.7]);
  assert.deepEqual(temperaturesOf(sent, "refine"), [0.7]);
});

test("lines translated one by one after a chunk fails use the connection's temperature", async (t) => {
  const sent = await translateWith(
    t,
    { ...SERENITY, temperature: 1 },
    { temperature: 0.3, chunkReply: (lines) => chatCompletion(JSON.stringify([...lines, "one line too many"])) },
  );

  assert.deepEqual(temperaturesOf(sent, "single"), [1, 1, 1, 1]);
});

test("an explicit zero stays zero on the first chunk attempt, a retry and refinement", async (t) => {
  const sent = await translateWith(
    t,
    { ...SERENITY, temperature: 0 },
    {
      temperature: 0.3,
      refinePass: true,
      chunkReply: (lines, attempt) =>
        attempt === 1
          ? new Response("overloaded", { status: 503 })
          : chatCompletion(JSON.stringify(lines.map((l) => "T " + l))),
    },
  );
  assert.deepEqual(temperaturesOf(sent, "chunk"), [0, 0]);
  assert.deepEqual(temperaturesOf(sent, "refine"), [0]);
});

test("a retried chunk raises the temperature from the connection's own, not from the global one", async (t) => {
  const sent = await translateWith(
    t,
    { ...SERENITY, temperature: 1 },
    {
      temperature: 0.3,
      chunkReply: (lines, attempt) =>
        attempt === 1
          ? new Response("overloaded", { status: 503 })
          : chatCompletion(JSON.stringify(lines.map((l) => `T ${l}`))),
    },
  );

  assert.deepEqual(temperaturesOf(sent, "chunk"), [1, 1.15]);
});
