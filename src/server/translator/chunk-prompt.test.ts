import "../scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import { translateChunk } from "./ai-client.js";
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

for (const disableToolCalls of [true, false]) {
  test(`a chunk request names its line count and keeps a two-line cue as one item (tool calls ${disableToolCalls ? "off" : "on"})`, async () => {
    const prompts: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = streamable((async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
      prompts.push(String(body.messages.find((message) => message.role === "user")?.content ?? ""));
      return chatCompletion(JSON.stringify(["你好", "再見\n朋友", "謝謝"]));
    }) as typeof fetch);
    try {
      const translated = await translateChunk(["Hello", "Goodbye\nfriend", "Thanks"], {
        apiKey: "",
        apiHost: "http://serenity.test/v1",
        model: "m",
        systemPrompt: "Translate.",
        temperature: 0.3,
        disableToolCalls,
      });
      assert.deepEqual(translated, ["你好", "再見\n朋友", "謝謝"]);
      assert.match(prompts[0], /exactly 3 items/);
      assert.match(prompts[0], /Never split one item into two/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}
