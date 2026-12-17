import "../scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { translateFile } from "./engine.js";
import { streamable } from "./streaming-chat-fixture.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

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

function userPrompt(init?: RequestInit): string {
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
  const content = body.messages.find((message) => message.role === "user")?.content;
  return typeof content === "string" ? content : "";
}

test("a reply with the wrong number of lines is reported as a reply that does not fit, not a connection failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-reply-mismatch-"));
  const srtPath = path.join(dir, "Serenity.srt");
  const outputPath = path.join(dir, "Serenity.chi.srt");
  fs.writeFileSync(
    srtPath,
    "1\n00:00:01,000 --> 00:00:02,000\nHello\n\n2\n00:00:03,000 --> 00:00:04,000\nBye\n",
    "utf8",
  );

  const reported: { id: string; invalidReply?: boolean }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/models")) return new Response("{}", { status: 200 });
    const prompt = userPrompt(init);
    if (!prompt.includes("Translate the following subtitles")) return chatCompletion("Summary: a test episode.");
    const lines = JSON.parse(prompt.slice(prompt.lastIndexOf("["))) as string[];
    const translated = lines.map((line) => `T ${line}`);
    return chatCompletion(JSON.stringify(url.includes("anchor") ? [...translated, "extra"] : translated));
  }) as typeof fetch);

  try {
    await translateFile({
      srtPath,
      outputPath,
      connections: [
        { id: "anchor", label: "Anchor", apiKey: "", apiHost: "http://anchor.test/v1", model: "m" },
        { id: "serenity", label: "Serenity", apiKey: "", apiHost: "http://serenity.test/v1", model: "m" },
      ],
      prompt: "Translate.",
      lang: "Chinese",
      additional: "",
      temperature: 0.3,
      chunkSize: 2,
      contextSize: 0,
      parallelChunks: 1,
      requestTimeoutMs: 5_000,
      disableToolCalls: true,
      onConnectionError: (info) => reported.push({ id: info.id, invalidReply: info.invalidReply }),
    });

    assert.deepEqual(reported, [{ id: "anchor", invalidReply: true }]);
    assert.match(fs.readFileSync(outputPath, "utf8"), /T Hello/);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
