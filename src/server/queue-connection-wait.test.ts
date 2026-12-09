import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { QueueStatus } from "../shared/jobs.js";
import {
  addJob,
  CHUNK,
  chatCompletion,
  config,
  db,
  moduleFetch,
  queue,
  splitSrt,
  srtCueTexts,
  useConnections,
} from "./queue-split-harness.js";
import { partialOutputPath } from "./translator/engine.js";
import { streamable } from "./translator/streaming-chat-fixture.js";
import { DependencyUnavailableError } from "./dependency-unavailable.js";
import { llmWait } from "./llm-wait.js";

const { default: express } = await import("express");
const { registerJobsRoutes } = await import("./routes/jobs.js");

const app = express();
registerJobsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address() as AddressInfo;
after(() => {
  server.closeAllConnections();
  server.close();
});

/** Calls the jobs API as the Library does. */
async function api<T>(method: string, path: string): Promise<T> {
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http.request({ host: "127.0.0.1", port, path, method }, resolve).on("error", reject).end();
  });
  let body = "";
  for await (const chunk of res) body += chunk;
  return JSON.parse(body) as T;
}

/** The queue as the Library's queue band reads it. */
const queueStatus = () => api<QueueStatus>("GET", "/api/queue/status");

const MINUTE_MS = 60_000;
const TICK_MS = 1_000;
// How far the mocked clock has moved, for timing the requests the LLM hosts see.
let clockMs = 0;

/** Moves the mocked clock a second at a time for up to `ms`, letting the queue act between ticks, and stops early once `done` holds. */
async function advance(t: TestContext, ms: number, done: () => boolean = () => false) {
  for (let elapsed = 0; elapsed < ms && !done(); elapsed += TICK_MS) {
    t.mock.timers.tick(TICK_MS);
    clockMs += TICK_MS;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function settled(promise: Promise<unknown>): () => boolean {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return () => done;
}

/**
 * "flapping": a host that is up only for a moment, so it answers a request after a quiet spell and none that follows it.
 * "dropping": a host that answers its availability check, but drops every chat request.
 * "proxy": a reverse proxy in front of a host that is away, answering every request with its own 502 page.
 */
type Reply = "unreachable" | "unauthorized" | "translate" | "flapping" | "dropping" | "proxy";

const FLAPPING_QUIET_MS = 30_000;

/** The cue lines a translation request asks for: a chunk sends an array, the per-line fallback one line. */
function requestedLines(init?: RequestInit): { lines: string[]; single: boolean } {
  const body = JSON.parse(String(init?.body ?? "{}"));
  const user = String(body.messages?.find((m: { role: string }) => m.role === "user")?.content ?? "");
  const payload: unknown = JSON.parse(user.slice(user.lastIndexOf("\n\n") + 2));
  return Array.isArray(payload) ? { lines: payload, single: false } : { lines: [String(payload)], single: true };
}

interface Llm {
  reply: Reply;
  requestedAt: number[];
  /** The lines of each translation request that got through, in order. */
  asked: string[][];
  /** A line the model refuses to translate, with a 400. */
  refused?: string;
  /** The HTTP status every chat request fails with, while the host still answers its availability check. */
  chatStatus?: number;
  /** Every translation request gets a finished reply with no text in it. */
  empty?: boolean;
  /** A host that answers nothing, such as "serenity.test", while the other host behaves as `reply` says. */
  down?: string;
  /** A line that keeps the host busy: its request fails, and the host answers nothing, its check included, for BUSY_MS. */
  busyLine?: string;
  busyUntil: number;
  /** Called after each translation the model sends. */
  onAnswer?: () => void;
  /** Answers a translation request in place of the model; "drop" fails it and keeps the host busy for BUSY_MS. */
  custom?: (lines: string[], single: boolean) => Response | "drop" | undefined;
}

/** How long a host stays busy after it is sent the busy line, as a single-threaded host still generating a reply nobody waits for. */
const BUSY_MS = 70_000;

const unreachable = () =>
  new TypeError("fetch failed", { cause: Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }) });
const dropped = () =>
  new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });

/** Every LLM host behaves as `reply` says, which the test can change mid-run, and notes when each request came. */
function useLlm(t: TestContext, reply: Reply): Llm {
  const llm: Llm = { reply, requestedAt: [], asked: [], busyUntil: Number.NEGATIVE_INFINITY };
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    const quiet = clockMs - (llm.requestedAt.at(-1) ?? Number.NEGATIVE_INFINITY) > FLAPPING_QUIET_MS;
    llm.requestedAt.push(clockMs);
    const url = String(input instanceof Request ? input.url : input);
    const busy = clockMs < llm.busyUntil;
    if (llm.reply === "unreachable" || (llm.reply === "flapping" && !quiet) || busy || new URL(url).host === llm.down) {
      throw unreachable();
    }
    if (llm.reply === "unauthorized") return new Response('{"error":"invalid api key"}', { status: 401 });
    if (llm.reply === "proxy")
      return new Response("<html><body><h1>502 Bad Gateway</h1></body></html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      });
    if (url.endsWith("/models")) return new Response('{"data":[]}', { status: 200 });
    if (llm.reply === "dropping") throw dropped();
    if (llm.chatStatus) return new Response('{"error":{"message":"server error"}}', { status: llm.chatStatus });
    if (String(init?.body).includes("subtitle content analyst")) return chatCompletion("Summary.");
    if (llm.empty) return chatCompletion("");
    const { lines, single } = requestedLines(init);
    llm.asked.push(lines);
    const custom = llm.custom?.(lines, single);
    if (custom === "drop") {
      llm.busyUntil = clockMs + BUSY_MS;
      throw dropped();
    }
    if (custom) return custom;
    if (llm.busyLine && lines.includes(llm.busyLine)) {
      llm.busyUntil = clockMs + BUSY_MS;
      throw dropped();
    }
    if (llm.refused && lines.includes(llm.refused)) return new Response('{"error":"refused"}', { status: 400 });
    const translated = lines.map((line) => `Z-${line}`);
    llm.onAnswer?.();
    return chatCompletion(single ? translated[0] : JSON.stringify(translated));
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = moduleFetch;
  });
  return llm;
}

interface RunOptions {
  /** "split" sends one file's chunks to both connections at once. */
  mode?: "fallback" | "parallel" | "split";
  /** Gives the job this many cues, translated `cuesPerChunk` per chunk and one chunk at a time. */
  cues?: number;
  cuesPerChunk?: number;
  /** Runs on the mocked clock before the queue starts, so a timer it sets is one the test controls and clears. */
  before?: () => void;
}

/** Two connections, in fallback mode unless `mode` says otherwise, so "every connection" means more than one. */
function useQueueRun(
  t: TestContext,
  reply: Reply,
  { mode = "fallback", cues, cuesPerChunk = 1, before }: RunOptions = {},
) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  before?.();
  useConnections(mode === "fallback" ? "fallback" : "parallel", [
    { id: "serenity", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
    { id: "anchor", label: "Anchor", provider: "local", model: "m", endpoint: "http://anchor.test/v1", order: 1 },
  ]);
  config.setSetting("llm_split_file", mode === "split" ? "1" : "0");
  const llm = useLlm(t, reply);
  const job = addJob({ srtExists: true, outputExists: false });
  if (cues) {
    CHUNK.size = cuesPerChunk;
    config.setSetting("parallel_chunks", "1");
    fs.writeFileSync(db.getJob(job)!.srt_path, splitSrt(cues), "utf8");
  }
  t.after(() => {
    queue.requestStop();
    db.deleteJob(job);
    config.setSetting("llm_split_file", "0");
    CHUNK.size = 20;
    config.setSetting("parallel_chunks", "");
  });
  return { llm, job, run: queue.processQueue() };
}

/** Lets the first run finish, which saves the job's analysis, and removes its output so the job can run again. */
async function finishFirstRun(t: TestContext, run: Promise<unknown>, job: number) {
  await advance(t, MINUTE_MS, settled(run));
  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  fs.rmSync(db.getJob(job)!.output_path);
}

/** Retries the job as the Library's Retry does. */
const retry = (job: number) => api("POST", `/api/jobs/${job}/retry`);

const outputCues = (job: number) => srtCueTexts(fs.readFileSync(db.getJob(job)!.output_path, "utf8"));

test("with every connection unreachable, the job stays pending and the queue waits for a connection", async (t) => {
  const { job, run } = useQueueRun(t, "unreachable");
  await advance(t, 5 * MINUTE_MS, settled(run));
  await advance(t, 30 * MINUTE_MS);

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  const status = await queueStatus();
  assert.deepEqual([status.running, status.waitingForConnection], [false, true]);
});

test("while it waits, the queue asks the connections again after 1, 2 and 5 minutes, then every 10", async (t) => {
  const { llm, run } = useQueueRun(t, "unreachable");
  await advance(t, 5 * MINUTE_MS, settled(run));
  const waitStart = clockMs;
  llm.requestedAt.length = 0;
  await advance(t, 30 * MINUTE_MS);

  const askedAfterMinutes = new Set(llm.requestedAt.map((at) => Math.round((at - waitStart) / MINUTE_MS)));
  assert.deepEqual([...askedAfterMinutes], [1, 3, 8, 18, 28]);
});

test("once a connection answers again, the waiting job runs to done with no user action", async (t) => {
  const { llm, job, run } = useQueueRun(t, "unreachable");
  await advance(t, 5 * MINUTE_MS, settled(run));
  llm.reply = "translate";
  await advance(t, 15 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.deepEqual(srtCueTexts(fs.readFileSync(db.getJob(job)!.output_path, "utf8")), ["Z-hello"]);
  assert.equal((await queueStatus()).waitingForConnection, false);
});

test("Stop during the wait ends it, and the job stays pending", async (t) => {
  const { llm, job, run } = useQueueRun(t, "unreachable");
  await advance(t, 5 * MINUTE_MS, settled(run));
  queue.requestStop();
  llm.reply = "translate";
  await advance(t, 30 * MINUTE_MS);

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  const status = await queueStatus();
  assert.deepEqual([status.running, status.waitingForConnection], [false, false]);
});

test("while Convert waits for a connection, a queue start joins the wait instead of failing a job to find out", async (t) => {
  const convertWork = { engine: "convert" as const, hasWork: () => true, resume: () => {} };
  const { llm, job, run } = useQueueRun(t, "unreachable", {
    before: () => llmWait.enter(convertWork, new DependencyUnavailableError("No LLM connection can be reached")),
  });
  t.after(() => llmWait.leave("convert"));
  await advance(t, MINUTE_MS / 2, settled(run));

  assert.equal(db.getJob(job)?.status, "pending");
  assert.deepEqual(llm.asked, [], "no translation request was sent");
  const status = await queueStatus();
  assert.deepEqual([status.running, status.waitingForConnection], [false, true]);
  assert.deepEqual(status.dependencyWaits[0]?.engines, ["convert", "translation"]);

  llm.reply = "translate";
  await advance(t, 15 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());
  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
});

test("a connection that answers 401 still fails the job", async (t) => {
  const { job, run } = useQueueRun(t, "unauthorized");
  await advance(t, 5 * MINUTE_MS, settled(run));

  assert.equal(db.getJob(job)?.status, "error");
  assert.match(db.getJob(job)?.error ?? "", /401/);
});

test("Start during the wait asks the connections at once, so a fixed connection runs the job without waiting for the next ask", async (t) => {
  const { llm, job, run } = useQueueRun(t, "unreachable");
  await advance(t, 5 * MINUTE_MS, settled(run));
  // The asks after 1, 3 and 8 minutes are behind; the next comes after 18.
  await advance(t, 9 * MINUTE_MS);
  llm.reply = "translate";
  await api("POST", "/api/queue/start");
  await advance(t, MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal((await queueStatus()).waitingForConnection, false);
});

test("once the job it waits for is deleted, the wait ends and the connections are asked no more", async (t) => {
  const { llm, job, run } = useQueueRun(t, "unreachable");
  await advance(t, 5 * MINUTE_MS, settled(run));
  await api("DELETE", `/api/jobs/${job}`);
  const deletedAt = clockMs;
  await advance(t, 30 * MINUTE_MS);

  const status = await queueStatus();
  assert.deepEqual([status.running, status.waitingForConnection], [false, false]);
  assert.deepEqual(
    llm.requestedAt.filter((at) => at > deletedAt),
    [],
  );
});

test("an ask that throws does not end the wait: the queue asks again and runs the job once a connection answers", async (t) => {
  const { llm, job, run } = useQueueRun(t, "unreachable");
  await advance(t, 5 * MINUTE_MS, settled(run));
  const stub = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("the ask broke");
  }) as typeof fetch;
  await advance(t, 2 * MINUTE_MS);
  globalThis.fetch = stub;
  llm.reply = "translate";
  await advance(t, 15 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
});

test("a host that answers each ask but drops before the job's probes is asked after 1, then 2 minutes, and the job fails on its third loss", async (t) => {
  const { llm, job, run } = useQueueRun(t, "unreachable");
  await advance(t, 5 * MINUTE_MS, settled(run));
  llm.reply = "flapping";
  await advance(t, 45 * MINUTE_MS);

  const quietSpells = llm.requestedAt
    .slice(1)
    .map((at, i) => at - llm.requestedAt[i])
    .filter((gap) => gap > FLAPPING_QUIET_MS);
  assert.deepEqual(
    quietSpells.map((gap) => Math.round(gap / MINUTE_MS)),
    [1, 2],
  );
  assert.equal(db.getJob(job)?.status, "error");
  assert.match(db.getJob(job)?.error ?? "", /Every LLM connection went away 3 times/);
  assert.equal((await queueStatus()).waitingForConnection, false);
});

for (const mode of ["fallback", "parallel", "split"] as const) {
  test(`a retried job that reuses its saved analysis waits for a connection instead of saving its source text as done (${mode})`, async (t) => {
    const { llm, job, run } = useQueueRun(t, "translate", { mode, cues: 3 });
    await finishFirstRun(t, run, job);
    llm.reply = "unreachable";
    await retry(job);
    await advance(t, 5 * MINUTE_MS);

    assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
    const status = await queueStatus();
    assert.deepEqual([status.running, status.waitingForConnection], [false, true]);
    assert.equal(fs.existsSync(db.getJob(job)!.output_path), false, "no output file holds the source text");
  });
}

test("a job that loses every connection after its first chunk keeps that chunk, waits, and finishes with real translations once a connection answers", async (t) => {
  const { llm, job, run } = useQueueRun(t, "translate", { cues: 3 });
  llm.onAnswer = () => {
    llm.reply = "unreachable";
    llm.onAnswer = undefined;
  };
  await advance(t, 5 * MINUTE_MS, settled(run));
  const output = db.getJob(job)!.output_path;

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  assert.equal((await queueStatus()).waitingForConnection, true);
  assert.equal(fs.existsSync(output), false, "no output file holds the source text");
  assert.equal(
    srtCueTexts(fs.readFileSync(partialOutputPath(output), "utf8"))[0],
    "Z-cue 1",
    "the preview keeps cue 1",
  );

  // A run started while every connection is still down resumes from the kept chunk and waits again.
  await api("POST", "/api/queue/stop");
  await api("POST", "/api/queue/start");
  await advance(t, 5 * MINUTE_MS);

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  assert.equal((await queueStatus()).waitingForConnection, true);
  assert.equal(fs.existsSync(output), false, "no output file holds the source text");

  llm.reply = "translate";
  llm.asked.length = 0;
  await advance(t, 15 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.deepEqual(outputCues(job), ["Z-cue 1", "Z-cue 2", "Z-cue 3"]);
  assert.deepEqual(llm.asked, [["cue 2"], ["cue 3"]], "cue 1 is not translated again");
});

test("a proxy that answers 502 for every connection mid-job keeps the finished chunk, waits with the proxy named, and finishes once the hosts are back", async (t) => {
  const { llm, job, run } = useQueueRun(t, "translate", { cues: 3 });
  llm.onAnswer = () => {
    llm.reply = "proxy";
    llm.onAnswer = undefined;
  };
  await advance(t, 5 * MINUTE_MS, settled(run));
  const output = db.getJob(job)!.output_path;

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  assert.equal(llmWait.status()?.cause, "proxy");
  assert.equal(fs.existsSync(output), false, "no output file holds the source text");
  assert.equal(srtCueTexts(fs.readFileSync(partialOutputPath(output), "utf8"))[0], "Z-cue 1");

  llm.reply = "translate";
  llm.asked.length = 0;
  await advance(t, 15 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.deepEqual(outputCues(job), ["Z-cue 1", "Z-cue 2", "Z-cue 3"]);
});

test("a line the model refuses while its connections answer keeps its source text, and the job is done", async (t) => {
  const { llm, job, run } = useQueueRun(t, "translate", { cues: 3 });
  await finishFirstRun(t, run, job);
  llm.refused = "cue 2";
  await retry(job);
  await advance(t, 5 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.deepEqual(outputCues(job), ["Z-cue 1", "cue 2", "Z-cue 3"]);
  assert.equal(db.getJob(job)?.kept_source_lines, 1, "the job records the line that kept its source text");
});

test("connections that answer their check but drop every request fail the job instead of saving its source text as done", async (t) => {
  const { job, run } = useQueueRun(t, "dropping", { cues: 3 });
  await advance(t, 5 * MINUTE_MS, settled(run));

  assert.equal(db.getJob(job)?.status, "error");
  assert.equal(fs.existsSync(db.getJob(job)!.output_path), false, "no output file holds the source text");
});

test("a job whose connections go away three times before it finishes another chunk fails, and the next job runs", async (t) => {
  const { llm, job } = useQueueRun(t, "translate", { cues: 3 });
  llm.busyLine = "cue 2";
  const next = addJob({ srtExists: true, outputExists: false });
  t.after(() => db.deleteJob(next));
  await advance(t, 30 * MINUTE_MS, () => db.getJob(next)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "error");
  assert.match(db.getJob(job)?.error ?? "", /Every LLM connection went away 3 times/);
  assert.equal(
    llm.asked.filter((lines) => lines.includes("cue 2")).length,
    3,
    "the chunk that loses the connections is sent three times",
  );
  assert.equal(db.getJob(next)?.status, "done", db.getJob(next)?.error ?? "");
});

test("a job whose partly saved chunk shrinks and grows back between losses of its connections fails on the third loss", async (t) => {
  const { llm, job } = useQueueRun(t, "translate", { cues: 8, cuesPerChunk: 4 });
  let chunkOneRuns = 0;
  const fail = (status: number) => new Response('{"error":{"message":"sick"}}', { status });
  llm.custom = (lines, single) => {
    if (!single && lines.includes("cue 1")) {
      chunkOneRuns += 1;
      return fail(400);
    }
    if (!single && lines.includes("cue 5")) return "drop";
    // Every other run the line fallback saves one line fewer of the first chunk.
    const failing = Math.ceil(chunkOneRuns / 2) % 2 === 1 ? ["cue 2"] : ["cue 2", "cue 4"];
    if (single && failing.includes(lines[0])) return fail(500);
    return undefined;
  };
  const next = addJob({ srtExists: true, outputExists: false });
  t.after(() => db.deleteJob(next));
  await advance(t, 120 * MINUTE_MS, () => db.getJob(next)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "error");
  assert.match(db.getJob(job)?.error ?? "", /Every LLM connection went away 3 times/);
  assert.equal(db.getJob(next)?.status, "done", db.getJob(next)?.error ?? "");
});

test("a job whose settings change while it waits counts the chunks it saves under the new settings as progress", async (t) => {
  const { llm, job } = useQueueRun(t, "translate", { cues: 5 });
  const prompt = config.getSetting("prompt");
  t.after(() => config.setSetting("prompt", prompt ?? ""));
  let answers = 0;
  llm.onAnswer = () => {
    answers += 1;
    // Each run saves more cues than the next, which starts over under a new prompt.
    if (answers >= 3) {
      llm.busyUntil = clockMs + BUSY_MS;
      config.setSetting("prompt", `Translate carefully, take ${answers}.`);
    }
  };
  await advance(t, 60 * MINUTE_MS, () => sentTimes(llm, "cue 1") >= 5 && queue.isWaitingForConnection());

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
});

test("a job that finishes a chunk each time before its connections go away runs to done, however often they go", async (t) => {
  const { llm, job } = useQueueRun(t, "translate", { cues: 5 });
  llm.onAnswer = () => {
    llm.busyUntil = clockMs + BUSY_MS;
  };
  await advance(t, 60 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.deepEqual(outputCues(job), ["Z-cue 1", "Z-cue 2", "Z-cue 3", "Z-cue 4", "Z-cue 5"]);
});

test("a server error from a two-line tail chunk on fails the job instead of saving its source text as done", async (t) => {
  const { llm, job, run } = useQueueRun(t, "translate", { cues: 4, cuesPerChunk: 2 });
  llm.onAnswer = () => {
    llm.chatStatus = 500;
    llm.onAnswer = undefined;
  };
  await advance(t, 5 * MINUTE_MS, settled(run));

  assert.equal(db.getJob(job)?.status, "error");
  assert.match(
    db.getJob(job)?.error ?? "",
    /HTTP 500[\s\S]*\nFinished chunks are kept, and Retry continues from them\.$/,
  );
  assert.equal(fs.existsSync(db.getJob(job)!.output_path), false, "no output file holds the source text");
});

test("a 401 on every chat request fails a one-cue job instead of saving its source text as done", async (t) => {
  const { llm, job, run } = useQueueRun(t, "translate");
  llm.chatStatus = 401;
  await advance(t, 5 * MINUTE_MS, settled(run));

  assert.equal(db.getJob(job)?.status, "error");
  assert.match(db.getJob(job)?.error ?? "", /HTTP 401/);
  assert.doesNotMatch(db.getJob(job)?.error ?? "", /Finished chunks are kept/, "no chunk was finished");
  assert.equal(fs.existsSync(db.getJob(job)!.output_path), false, "no output file holds the source text");
});

test("with one connection down, a server error from the other fails the job instead of saving its source text as done", async (t) => {
  const { llm, job, run } = useQueueRun(t, "translate", { cues: 2 });
  llm.down = "serenity.test";
  llm.chatStatus = 500;
  await advance(t, 5 * MINUTE_MS, settled(run));

  assert.equal(db.getJob(job)?.status, "error");
  assert.match(db.getJob(job)?.error ?? "", /HTTP 500/);
  assert.equal(fs.existsSync(db.getJob(job)!.output_path), false, "no output file holds the source text");
});

test("with one connection down, a line the other declines keeps its source text, and the job is done", async (t) => {
  const { llm, job, run } = useQueueRun(t, "translate", { cues: 3 });
  llm.down = "serenity.test";
  llm.refused = "cue 2";
  await advance(t, 5 * MINUTE_MS, settled(run));

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.deepEqual(outputCues(job), ["Z-cue 1", "cue 2", "Z-cue 3"]);
});

interface SickServer {
  name: string;
  cues: number;
  cuesPerChunk: number;
  sicken: (llm: Llm) => void;
  error: RegExp;
}

const sickServers: SickServer[] = [
  {
    name: "a 400 on every request",
    cues: 2,
    cuesPerChunk: 2,
    sicken: (llm) => {
      llm.chatStatus = 400;
    },
    error: /HTTP 400/,
  },
  {
    name: "a 422 on every request",
    cues: 2,
    cuesPerChunk: 2,
    sicken: (llm) => {
      llm.chatStatus = 422;
    },
    error: /HTTP 422/,
  },
  {
    name: "an empty reply to every request",
    cues: 2,
    cuesPerChunk: 2,
    sicken: (llm) => {
      llm.empty = true;
    },
    error: /empty single-line translation/,
  },
  {
    name: "one connection down and a 400 on every request to the other",
    cues: 2,
    cuesPerChunk: 2,
    sicken: (llm) => {
      llm.down = "serenity.test";
      llm.chatStatus = 400;
    },
    error: /HTTP 400/,
  },
  {
    name: "a 400 on every request from a two-line tail chunk on",
    cues: 4,
    cuesPerChunk: 2,
    sicken: (llm) => {
      llm.onAnswer = () => {
        llm.chatStatus = 400;
        llm.onAnswer = undefined;
      };
    },
    error: /HTTP 400/,
  },
];

for (const sick of sickServers) {
  test(`${sick.name} fails the job with the server's error instead of saving its source text as done`, async (t) => {
    const { llm, job, run } = useQueueRun(t, "translate", { cues: sick.cues, cuesPerChunk: sick.cuesPerChunk });
    sick.sicken(llm);
    await advance(t, 5 * MINUTE_MS, settled(run));

    assert.equal(db.getJob(job)?.status, "error");
    assert.match(db.getJob(job)?.error ?? "", sick.error);
    assert.equal(fs.existsSync(db.getJob(job)!.output_path), false, "no output file holds the source text");
  });
}

/** The waits of a queue between its asks: the quiet spells in which no host heard from it. */
function waitsInMinutes(llm: Llm): number[] {
  return llm.requestedAt
    .slice(1)
    .map((at, i) => at - llm.requestedAt[i])
    .filter((gap) => gap > FLAPPING_QUIET_MS)
    .map((gap) => Math.round(gap / MINUTE_MS));
}

test("a job that saves a chunk before each loss of its connections waits one minute each time", async (t) => {
  const { llm, job } = useQueueRun(t, "translate", { cues: 4 });
  llm.onAnswer = () => {
    llm.busyUntil = clockMs + BUSY_MS;
  };
  await advance(t, 60 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.deepEqual(waitsInMinutes(llm), [1, 1, 1]);
});

const sentTimes = (llm: Llm, line: string) => llm.asked.filter((lines) => lines.includes(line)).length;

/** Runs the job until the queue waits after its second loss of every connection, with no chunk saved in between. */
async function useJobThatLostItsConnectionsTwice(t: TestContext) {
  const { llm, job } = useQueueRun(t, "translate", { cues: 2 });
  llm.busyLine = "cue 1";
  await advance(t, 30 * MINUTE_MS, () => sentTimes(llm, "cue 1") === 2 && queue.isWaitingForConnection());
  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  return { llm, job };
}

test("after Stop, a job that lost its connections twice waits again on its next loss instead of failing", async (t) => {
  const { llm, job } = await useJobThatLostItsConnectionsTwice(t);
  await api("POST", "/api/queue/stop");
  await api("POST", "/api/queue/start");
  await advance(t, 30 * MINUTE_MS, () => sentTimes(llm, "cue 1") === 3 && queue.isWaitingForConnection());

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  assert.equal(queue.isWaitingForConnection(), true);
});

test("after a forced re-translate, a job that lost its connections twice waits again on its next loss instead of failing", async (t) => {
  const { llm, job } = await useJobThatLostItsConnectionsTwice(t);
  await api("POST", `/api/jobs/${job}/force`);
  await advance(t, 30 * MINUTE_MS, () => sentTimes(llm, "cue 1") === 3 && queue.isWaitingForConnection());

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  assert.equal(queue.isWaitingForConnection(), true);
});

test("after Retry, a job that lost its connections twice waits again on its next loss instead of failing", async (t) => {
  const { llm, job } = await useJobThatLostItsConnectionsTwice(t);
  await retry(job);
  await advance(t, 30 * MINUTE_MS, () => sentTimes(llm, "cue 1") === 3 && queue.isWaitingForConnection());

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  assert.equal(queue.isWaitingForConnection(), true);
});

test("after Retry, a job that failed on its third loss of its connections waits on its next loss instead of failing", async (t) => {
  const { llm, job } = useQueueRun(t, "translate", { cues: 2 });
  llm.busyLine = "cue 1";
  await advance(t, 30 * MINUTE_MS, () => db.getJob(job)?.status === "error");
  assert.match(db.getJob(job)?.error ?? "", /Every LLM connection went away 3 times/);
  await retry(job);
  await advance(t, 30 * MINUTE_MS, () => sentTimes(llm, "cue 1") === 4 && queue.isWaitingForConnection());

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  assert.equal(queue.isWaitingForConnection(), true);
});
