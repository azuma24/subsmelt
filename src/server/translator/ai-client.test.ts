import "../scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  parseRetryAfter,
  rateLimitRetryDelayMs,
  extractUsage,
  translateChunk,
  translateSingle,
  type TokenUsage,
} from "./ai-client.js";
import { refineChunk } from "./prompt.js";
import { completionAsSse, wantsStream } from "./streaming-chat-fixture.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

type ChatMessage = {
  content: string | null;
  reasoning_content?: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
};
type ChatRequest = {
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
};

/**
 * Runs `fn` against a local OpenAI-compatible endpoint and returns how many
 * requests it received. "hang" accepts requests and never answers them.
 */
async function withChatServer(
  message: ChatMessage | "hang" | ((request: ChatRequest) => ChatMessage),
  fn: (apiHost: string) => Promise<void>,
): Promise<number> {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    if (message === "hang") return;
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const reply = typeof message === "function" ? message(JSON.parse(body) as ChatRequest) : message;
      const completion = {
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: "test-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", ...reply },
            finish_reason: reply.tool_calls ? "tool_calls" : "stop",
          },
        ],
      };
      if (wantsStream(body)) {
        res.setHeader("content-type", "text/event-stream");
        res.end(completionAsSse(completion));
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(completion));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}/v1`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  return requests;
}

function modelOpts(apiHost: string) {
  return { apiKey: "", apiHost, model: "test-model", systemPrompt: "Translate.", temperature: 0 };
}

function arrayReply(request: ChatRequest, key: "translated" | "refined", values: string[]): ChatMessage {
  const toolName = request.tools?.[0]?.function.name;
  return toolName
    ? {
        content: null,
        tool_calls: [
          {
            id: "test-call",
            type: "function",
            function: { name: toolName, arguments: JSON.stringify({ [key]: values }) },
          },
        ],
      }
    : { content: JSON.stringify(values) };
}

function promptArray(request: ChatRequest): unknown[] {
  const prompt = request.messages.find((message) => message.role === "user")?.content ?? "";
  return JSON.parse(prompt.split("\n\n").find((part) => part.startsWith("[")) ?? "[]") as unknown[];
}

for (const disableToolCalls of [false, true]) {
  const mode = disableToolCalls ? "plain text" : "tools";

  test(`translateSingle keeps blank sources empty without a request (${mode})`, async () => {
    const requests = await withChatServer({ content: "invented text" }, async (apiHost) => {
      for (const source of ["", " \t\r\n", "\u3000"]) {
        assert.equal(await translateSingle(source, { ...modelOpts(apiHost), disableToolCalls }), "");
      }
    });
    assert.equal(requests, 0);
  });

  test(`translateChunk keeps blank and empty batches without a request (${mode})`, async () => {
    const requests = await withChatServer(
      (request) => arrayReply(request, "translated", ["invented text", "invented text"]),
      async (apiHost) => {
        const opts = { ...modelOpts(apiHost), disableToolCalls };
        assert.deepEqual(await translateChunk(["", " \t\n"], opts), ["", ""]);
        assert.deepEqual(await translateChunk([], opts), []);
      },
    );
    assert.equal(requests, 0);
  });

  test(`translateChunk preserves blank positions and only sends nonblank sources (${mode})`, async () => {
    const sent: unknown[][] = [];
    const requests = await withChatServer(
      (request) => {
        const source = promptArray(request);
        sent.push(source);
        return arrayReply(
          request,
          "translated",
          source.map((text) =>
            text === " first " ? "translated first" : text === "last" ? "translated last" : "invented text",
          ),
        );
      },
      async (apiHost) => {
        assert.deepEqual(
          await translateChunk(["", " first ", " \t\n", "last", "\u3000"], {
            ...modelOpts(apiHost),
            disableToolCalls,
          }),
          ["", "translated first", "", "translated last", ""],
        );
      },
    );
    assert.equal(requests, 1);
    assert.deepEqual(sent, [[" first ", "last"]]);
  });

  test(`refineChunk keeps blank and empty batches without a request (${mode})`, async () => {
    const requests = await withChatServer(
      (request) => arrayReply(request, "refined", ["invented text", "invented text"]),
      async (apiHost) => {
        const opts = { ...modelOpts(apiHost), lang: "French", additional: "", disableToolCalls };
        assert.deepEqual(await refineChunk(["", " \t\n"], ["old hallucination", ""], opts), ["", ""]);
        assert.deepEqual(await refineChunk([], [], opts), []);
      },
    );
    assert.equal(requests, 0);
  });

  test(`refineChunk preserves blank positions and sends matching nonblank drafts (${mode})`, async () => {
    const sent: unknown[][] = [];
    const requests = await withChatServer(
      (request) => {
        const pairs = promptArray(request) as { original: string; draft: string }[];
        sent.push(pairs.map(({ original, draft }) => ({ original, draft })));
        return arrayReply(
          request,
          "refined",
          pairs.map(({ original }) =>
            original === " first " ? "refined first" : original === "last" ? "refined last" : "invented text",
          ),
        );
      },
      async (apiHost) => {
        assert.deepEqual(
          await refineChunk(
            ["", " first ", " \t\n", "last", "\u3000"],
            ["old hallucination", "draft first", "", "draft last", ""],
            { ...modelOpts(apiHost), lang: "French", additional: "", disableToolCalls },
          ),
          ["", "refined first", "", "refined last", ""],
        );
      },
    );
    assert.equal(requests, 1);
    assert.deepEqual(sent, [
      [
        { original: " first ", draft: "draft first" },
        { original: "last", draft: "draft last" },
      ],
    ]);
  });
}

for (const reason of [new Error("STOP_REQUESTED"), new Error("JOB_CANCELLED")]) {
  test(`blank translation requests respect ${reason.message}`, async () => {
    const opts = { ...modelOpts("http://unused.test/v1"), abortSignal: AbortSignal.abort(reason) };
    await assert.rejects(translateSingle("", opts), { message: reason.message });
    await assert.rejects(translateChunk(["", " \t\n"], opts), { message: reason.message });
    await assert.rejects(refineChunk([""], ["old hallucination"], { ...opts, lang: "French", additional: "" }), {
      message: reason.message,
    });
  });
}

test("refineChunk keeps its null fallback for an invalid mixed-batch response", async () => {
  await withChatServer({ content: '["too short"]' }, async (apiHost) => {
    assert.equal(
      await refineChunk(["first", "", "last"], ["draft first", "", "draft last"], {
        ...modelOpts(apiHost),
        lang: "French",
        additional: "",
        disableToolCalls: true,
      }),
      null,
    );
  });
});

async function translateSingleReply(message: ChatMessage, disableToolCalls = true): Promise<string> {
  let out = "";
  await withChatServer(message, async (apiHost) => {
    out = await translateSingle("source line", { ...modelOpts(apiHost), disableToolCalls });
  });
  return out;
}

// ── translateSingle: plain-text replies ─────────────────────────────────────

test("translateSingle: keeps a reply with 「」 quotes whole", async () => {
  assert.equal(await translateSingleReply({ content: "他說「我要走了」然後離開" }), "他說「我要走了」然後離開");
});

test('translateSingle: keeps a reply with "" quotes whole', async () => {
  assert.equal(await translateSingleReply({ content: 'He said "no" to her' }), 'He said "no" to her');
});

test("translateSingle: keeps both lines of a two-line reply", async () => {
  assert.equal(await translateSingleReply({ content: "Je suis\nfatigué" }), "Je suis\nfatigué");
});

test("translateSingle: keeps a dialogue-dash reply that contains quotes whole", async () => {
  assert.equal(await translateSingleReply({ content: "- 他說「好」\n- 走吧" }), "- 他說「好」\n- 走吧");
});

// Lines that open like a model's working notes but are the translation itself.
for (const reply of [
  "Wait for me,\nI am coming.",
  "Finally home.\nI missed this place.",
  'Actually, he called it "home".',
  ">> 你好。\n我是約翰。",
  "# 你是我的陽光 #\n我唯一的陽光",
]) {
  for (const disableToolCalls of [true, false]) {
    test(`translateSingle: keeps ${JSON.stringify(reply)} whole (${disableToolCalls ? "plain text" : "tools"})`, async () => {
      assert.equal(await translateSingleReply({ content: reply }, disableToolCalls), reply);
    });
  }
}

test("translateSingle: a reply after a closed think block is the translation, whole", async () => {
  const content = "<think>\nLet me keep it short.\n</think>\n\nWait for me,\nI am coming.";
  assert.equal(await translateSingleReply({ content }), "Wait for me,\nI am coming.");
});

test("translateSingle: extracts the final answer from an unclosed think block", async () => {
  const content = "<think>\nLet me keep it short.\nFinal: 「我要走了」";
  assert.equal(await translateSingleReply({ content }), "我要走了");
});

test("translateSingle: extracts the final answer from working notes too long to be a line", async () => {
  const content = `${"Let me weigh the tone of this line once more.\n".repeat(12)}Final: 「我要走了」`;
  assert.equal(await translateSingleReply({ content }), "我要走了");
});

test("translateSingle: drops a heading above the translation", async () => {
  assert.equal(await translateSingleReply({ content: "**Translation:**\n等等我，\n我來了。" }), "等等我，\n我來了。");
});

test("translateSingle: extracts the final answer from a reasoning-only reply", async () => {
  const reasoning = [
    "*   Source: I'm leaving.",
    "*   Target language: Traditional Chinese.",
    "Let's keep it short and natural.",
    "Final: 「我要走了」",
  ].join("\n");
  assert.equal(await translateSingleReply({ content: "", reasoning_content: reasoning }), "我要走了");
});

test("translateChunk rejects numbered replies that skip a cue even when the total count matches", async () => {
  await withChatServer({ content: "1. 第一行\n3. 第三行" }, async (apiHost) => {
    await assert.rejects(
      translateChunk(["first", "second"], { ...modelOpts(apiHost), disableToolCalls: true }),
      /2 cues requested, no array, finish reason: stop/,
    );
  });
});

// ── tool-call path timeouts ─────────────────────────────────────────────────

async function timedOutToolCall(run: (apiHost: string) => Promise<unknown>) {
  let message: string | undefined;
  const requests = await withChatServer("hang", async (apiHost) => {
    message = await run(apiHost).then(
      () => "resolved",
      (error: Error) => error.message,
    );
  });
  return { requests, message };
}

test("translateChunk: a tool-call timeout surfaces without a plain-text retry", async () => {
  const outcome = await timedOutToolCall((apiHost) =>
    translateChunk(["source line"], { ...modelOpts(apiHost), requestTimeoutMs: 50 }),
  );
  assert.deepEqual(outcome, { requests: 1, message: "Request timeout: no output for 50ms" });
});

test("translateSingle: a tool-call timeout surfaces without a plain-text retry", async () => {
  const outcome = await timedOutToolCall((apiHost) =>
    translateSingle("source line", { ...modelOpts(apiHost), requestTimeoutMs: 50 }),
  );
  assert.deepEqual(outcome, { requests: 1, message: "Request timeout: no output for 50ms" });
});

test("translateChunk: a tool call that streams for longer than the timeout still completes", async () => {
  const GAP_MS = 60;
  const args = JSON.stringify({ translated: ["第一行", "第二行"] });
  const pieces = args.match(/.{1,6}/gu) ?? [];
  const chunk = (delta: object, finishReason: string | null = null) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "test-model", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  const toolDelta = (fn: object, id?: string) =>
    chunk({ tool_calls: [{ index: 0, id, type: "function", function: fn }] });

  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(toolDelta({ name: "submit_translation", arguments: "" }, "call_1"));
    let sent = 0;
    const timer = setInterval(() => {
      if (sent < pieces.length) {
        res.write(toolDelta({ arguments: pieces[sent++] }));
        return;
      }
      clearInterval(timer);
      res.end(`${chunk({}, "tool_calls")}data: [DONE]\n\n`);
    }, GAP_MS);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const requestTimeoutMs = 200;
  assert.ok(pieces.length * GAP_MS > requestTimeoutMs, "the reply outlasts the timeout");
  try {
    const translated = await translateChunk(["first", "second"], {
      ...modelOpts(`http://127.0.0.1:${port}/v1`),
      requestTimeoutMs,
    });
    assert.deepEqual(translated, ["第一行", "第二行"]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

// ── parseRetryAfter ─────────────────────────────────────────────────────────

test("parseRetryAfter: delta-seconds is converted to ms", () => {
  assert.equal(parseRetryAfter("120"), 120_000);
  assert.equal(parseRetryAfter("0"), 0);
  assert.equal(parseRetryAfter(" 5 "), 5_000);
});

test("parseRetryAfter: HTTP-date is converted to a delay relative to now", () => {
  const now = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");
  const future = "Wed, 21 Oct 2015 07:28:30 GMT"; // +30s
  assert.equal(parseRetryAfter(future, now), 30_000);
});

test("parseRetryAfter: a past HTTP-date clamps to 0", () => {
  const now = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");
  const past = "Wed, 21 Oct 2015 07:27:00 GMT"; // -60s
  assert.equal(parseRetryAfter(past, now), 0);
});

test("parseRetryAfter: missing/empty/garbage returns null", () => {
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter(undefined), null);
  assert.equal(parseRetryAfter(""), null);
  assert.equal(parseRetryAfter("not-a-date"), null);
});

// ── rateLimitRetryDelayMs ───────────────────────────────────────────────────

test("rateLimitRetryDelayMs: 429 with Retry-After header (statusCode)", () => {
  const err = { statusCode: 429, responseHeaders: { "retry-after": "10" } };
  assert.equal(rateLimitRetryDelayMs(err), 10_000);
});

test("rateLimitRetryDelayMs: 503 honored and reads case-insensitive header", () => {
  const err = { status: 503, responseHeaders: { "Retry-After": "7" } };
  assert.equal(rateLimitRetryDelayMs(err), 7_000);
});

test("rateLimitRetryDelayMs: caps the wait at maxMs", () => {
  const err = { statusCode: 429, responseHeaders: { "retry-after": "9999" } };
  assert.equal(rateLimitRetryDelayMs(err, 60_000), 60_000);
});

test("rateLimitRetryDelayMs: 429 without Retry-After returns 0 (caller backs off)", () => {
  const err = { statusCode: 429 };
  assert.equal(rateLimitRetryDelayMs(err), 0);
});

test("rateLimitRetryDelayMs: reads a Headers-like object via get()", () => {
  const headers = new Headers({ "retry-after": "3" });
  const err = { status: 429, response: { status: 429, headers } };
  assert.equal(rateLimitRetryDelayMs(err), 3_000);
});

test("rateLimitRetryDelayMs: non-rate-limit error returns null", () => {
  assert.equal(rateLimitRetryDelayMs({ statusCode: 500 }), null);
  assert.equal(rateLimitRetryDelayMs({ message: "boom" }), null);
  assert.equal(rateLimitRetryDelayMs(new Error("network")), null);
});

test("rateLimitRetryDelayMs: detects rate limit from message text", () => {
  assert.equal(rateLimitRetryDelayMs({ message: "Rate limit exceeded" }), 0);
});

// ── extractUsage ────────────────────────────────────────────────────────────

test("extractUsage: v6 shape (inputTokens/outputTokens)", () => {
  const u = extractUsage({ usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } });
  assert.deepEqual(u, {
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  });
});

test("extractUsage: legacy shape (promptTokens/completionTokens)", () => {
  const u = extractUsage({ usage: { promptTokens: 8, completionTokens: 3 } });
  assert.deepEqual(u, { inputTokens: 8, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
});

test("extractUsage: undefined fields treated as 0", () => {
  const u = extractUsage({ usage: { inputTokens: 5, outputTokens: undefined } });
  assert.deepEqual(u, { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
});

test("extractUsage: cache and reasoning breakdowns come from the token details", () => {
  const u = extractUsage({
    usage: {
      inputTokens: 1200,
      inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 900, cacheWriteTokens: 100 },
      outputTokens: 300,
      outputTokenDetails: { textTokens: 120, reasoningTokens: 180 },
      totalTokens: 1500,
    },
  });
  assert.deepEqual(u, {
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadTokens: 900,
    cacheWriteTokens: 100,
    reasoningTokens: 180,
  });
});

test("extractUsage: undefined breakdown fields are 0", () => {
  const u = extractUsage({
    usage: {
      inputTokens: 7,
      inputTokenDetails: { cacheReadTokens: undefined },
      outputTokens: 2,
      outputTokenDetails: { reasoningTokens: undefined },
    },
  });
  assert.deepEqual(u, { inputTokens: 7, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
});

test("extractUsage: no usage / all-zero returns null", () => {
  assert.equal(extractUsage({}), null);
  assert.equal(extractUsage(null), null);
  assert.equal(extractUsage({ usage: { inputTokens: 0, outputTokens: 0 } }), null);
});

// ── usage aggregation (the pattern callers use with onUsage) ─────────────────

test("usage aggregation: incremental onUsage callbacks sum to a file total", () => {
  const total = { inputTokens: 0, outputTokens: 0 };
  const onUsage = (u: TokenUsage) => {
    total.inputTokens += u.inputTokens;
    total.outputTokens += u.outputTokens;
  };

  // Simulate analysis + 2 chunks + 1 refine each reporting usage.
  for (const r of [
    { usage: { inputTokens: 100, outputTokens: 20 } },
    { usage: { inputTokens: 50, outputTokens: 30 } },
    { usage: { promptTokens: 40, completionTokens: 10 } },
    { usage: { inputTokens: 25, outputTokens: 5 } },
  ]) {
    const u = extractUsage(r);
    if (u) onUsage(u);
  }

  assert.deepEqual(total, { inputTokens: 215, outputTokens: 65 });
});
