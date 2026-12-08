import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { BenchmarkEvent } from "../../shared/benchmark.js";

// config.ts, db.ts and logger.ts read these at import, so point them at a scratch folder first.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-connection-benchmark-"));
process.env.CONFIG_DIR = path.join(scratch, "config");
process.env.DATA_DIR = path.join(scratch, "data");
process.env.MEDIA_DIR = path.join(scratch, "media");

const { default: express } = await import("express");
const { setSetting } = await import("../config.js");
const { addSSEClient } = await import("../sse.js");
const { resetRunState, setJobConnection } = await import("../queue/state.js");
const { registerConnectionBenchmarkRoutes } = await import("./connection-benchmark.js");
const { cancelBenchmark, startBenchmark } = await import("../connection-benchmark.js");
const { streamable } = await import("../translator/streaming-chat-fixture.js");

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

/** Chat requests wait here while a test holds them, so a run stays in progress. */
let hold: Promise<void> | null = null;
let chatRequests = 0;
const realFetch = globalThis.fetch;
const llmFetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.pathname === "/health") return Response.json({ status: "ok", max_batch_size: 2 });
  if (!url.pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
  chatRequests++;
  if (hold) {
    const signal = init?.signal;
    await Promise.race([
      hold,
      new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }),
      ),
    ]);
  }
  const content = JSON.stringify(["a", "b", "c", "d", "e"]);
  return Response.json({
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  });
}) as typeof fetch);
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  return url.startsWith("http://llm.test") ? llmFetch(input, init) : realFetch(input, init);
}) as typeof fetch;

const app = express();
app.use(express.json());
app.get("/api/events", (_req, res) => addSSEClient(res));
registerConnectionBenchmarkRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const events: BenchmarkEvent[] = [];
const stream = new AbortController();
const sse = await realFetch(`${base}/api/events`, { signal: stream.signal });
void (async () => {
  const reader = (sse.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = /^event: connection:benchmark\ndata: (.*)$/s.exec(block)?.[1];
        if (data) events.push(JSON.parse(data));
      }
    }
  } catch {
    // the stream closes when the tests end
  }
})();

after(() => {
  stream.abort();
  globalThis.fetch = realFetch;
  server.closeAllConnections();
  server.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const CARD = { provider: "local", model: "anchor-model", endpoint: "http://llm.test/v1", connectionId: "anchor" };

const post = (url: string, body: object) =>
  realFetch(`${base}${url}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function eventFor(runId: string, type: BenchmarkEvent["type"]): Promise<BenchmarkEvent> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = events.find((e) => e.runId === runId && e.type === type);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`no ${type} event for ${runId}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("the limit preview reports the server's own limit and the steps it allows", async () => {
  const res = await post("/api/connections/benchmark/limit", CARD);
  assert.deepEqual(await res.json(), {
    advertised: { limit: 2, source: "tensorfold max_batch_size" },
    plan: [1, 2],
  });
});

test("a benchmark answers at once and streams its steps and result over SSE", async () => {
  const res = await post("/api/connections/benchmark", { ...CARD, runId: "run-serenity" });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { runId: "run-serenity" });

  const start = await eventFor("run-serenity", "start");
  assert.deepEqual(start.type === "start" && start.plan, [1, 2]);
  const done = await eventFor("run-serenity", "done");
  assert.ok(done.type === "done");
  assert.deepEqual(
    done.result.steps.map((s) => [s.concurrency, s.status, s.outputTokens]),
    [
      [1, "ok", 20],
      [2, "ok", 40],
    ],
  );
  assert.deepEqual(
    events.filter((e) => e.runId === "run-serenity").map((e) => e.type),
    ["start", "step-start", "step", "step-start", "step", "done"],
  );
});

test("a second benchmark while one runs is refused with 409, and cancelling ends the first", async () => {
  let release = () => {};
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const first = await post("/api/connections/benchmark", { ...CARD, runId: "run-held" });
    assert.equal(first.status, 202);
    await eventFor("run-held", "step-start");

    const second = await post("/api/connections/benchmark", { ...CARD, runId: "run-second" });
    assert.equal(second.status, 409);
    assert.equal((await second.json()).code, "benchmark_running");

    const cancel = await realFetch(`${base}/api/connections/benchmark`, { method: "DELETE" });
    assert.deepEqual(await cancel.json(), { cancelled: true });
    const done = await eventFor("run-held", "done");
    assert.equal(done.type === "done" && done.result.stoppedBy, "cancelled");
  } finally {
    release();
    hold = null;
  }

  // The slot is free again once the cancelled run has wound down.
  const deadline = Date.now() + 5_000;
  let again = await post("/api/connections/benchmark", { ...CARD, runId: "run-after" });
  while (again.status === 409 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    again = await post("/api/connections/benchmark", { ...CARD, runId: "run-after" });
  }
  assert.equal(again.status, 202);
  await eventFor("run-after", "done");
});

test("the engine itself refuses a second start, and a cancel reaches the run that holds the slot", async () => {
  let release = () => {};
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const conn = { apiKey: "", apiHost: "http://llm.test/v1", model: "anchor-model", temperature: 0 };
  try {
    assert.equal(startBenchmark("engine-first", conn, "anchor"), true);
    await eventFor("engine-first", "step-start");
    assert.equal(startBenchmark("engine-second", conn, "anchor"), false);

    assert.equal(cancelBenchmark(), true);
    const done = await eventFor("engine-first", "done");
    assert.equal(done.type === "done" && done.result.stoppedBy, "cancelled");
    assert.equal(
      events.some((e) => e.runId === "engine-second"),
      false,
      "the refused run never started",
    );
  } finally {
    release();
    hold = null;
  }
  const deadline = Date.now() + 5_000;
  while (!startBenchmark("engine-after", conn, "anchor") && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await eventFor("engine-after", "done");
});

test("a connection translating a job is refused, by id or by its server", async () => {
  setSetting(
    "llm_connections",
    JSON.stringify([{ id: "anchor", label: "Anchor", provider: "local", model: "m", endpoint: "http://llm.test/v1" }]),
  );
  setJobConnection(7, { id: "anchor", label: "Anchor", host: "http://llm.test/v1", model: "m" });
  try {
    const requestsBefore = chatRequests;
    for (const body of [CARD, { ...CARD, connectionId: undefined }]) {
      const res = await post("/api/connections/benchmark", body);
      assert.equal(res.status, 409);
      const answer = await res.json();
      assert.equal(answer.code, "connection_busy");
      assert.match(answer.error, /Anchor is translating a job/);
    }
    assert.equal(chatRequests, requestsBefore, "nothing was sent to the busy server");
  } finally {
    resetRunState();
  }
});
