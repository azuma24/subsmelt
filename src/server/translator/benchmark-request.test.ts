import "../scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import { BENCHMARK_LINES, createBenchmarkRequest, estimateTokens } from "./benchmark-request.js";
import { streamable } from "./streaming-chat-fixture.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const CONN = { apiKey: "anchor-key", apiHost: "http://anchor.test/v1", model: "anchor-model", temperature: 0.6 };

function useChat(t: { after(fn: () => void): void }, usage: object | undefined) {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const requests: { body: Record<string, unknown>; auth: string | null }[] = [];
  globalThis.fetch = streamable((async (_input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      body: JSON.parse(String(init?.body)),
      auth: new Headers(init?.headers).get("authorization"),
    });
    const content = JSON.stringify(BENCHMARK_LINES.map(() => "你好"));
    return new Response(
      JSON.stringify({
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch);
  return requests;
}

test("a benchmark request is a short chunk request with a tight output cap, counted from the server's usage", async (t) => {
  const requests = useChat(t, { prompt_tokens: 120, completion_tokens: 42, total_tokens: 162 });
  const sample = await createBenchmarkRequest(CONN, "Translate to Chinese.")(new AbortController().signal);

  assert.deepEqual(
    { tokens: sample.outputTokens, estimated: sample.estimated, finished: sample.finished },
    { tokens: 42, estimated: false, finished: true },
  );
  const [{ body, auth }] = requests;
  assert.equal(auth, "Bearer anchor-key");
  assert.equal(body.model, "anchor-model");
  assert.equal(body.temperature, 0.6);
  assert.equal(body.max_tokens, 300);
  const user = (body.messages as { role: string; content: string }[]).find((m) => m.role === "user")?.content ?? "";
  assert.deepEqual(JSON.parse(user.slice(user.lastIndexOf("["))), BENCHMARK_LINES);
  assert.equal(BENCHMARK_LINES.length, 5);
});

test("a server that reports no usage gets its tokens estimated from the streamed text", async (t) => {
  useChat(t, undefined);
  const sample = await createBenchmarkRequest(CONN, "Translate to Chinese.")(new AbortController().signal);

  assert.equal(sample.estimated, true);
  assert.equal(sample.outputTokens, estimateTokens(JSON.stringify(BENCHMARK_LINES.map(() => "你好"))));
});

test("the estimate counts about four Latin characters or one other character per token", () => {
  assert.equal(estimateTokens("abcdefgh"), 2);
  assert.equal(estimateTokens("你好"), 2);
});

test("a request whose step was aborted resolves with what it streamed, as unfinished", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        const chunk = { choices: [{ index: 0, delta: { content: '["Serenity' }, finish_reason: null }] };
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  const step = new AbortController();
  setTimeout(() => step.abort(), 50);
  const sample = await createBenchmarkRequest(CONN, "Translate.")(step.signal);
  assert.deepEqual(
    { tokens: sample.outputTokens, finished: sample.finished },
    { tokens: estimateTokens('["Serenity'), finished: false },
  );
});
