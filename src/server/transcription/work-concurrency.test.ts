import test, { after, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

// config.ts, scanner.ts and transcription/work.ts read these at import, so point them at a scratch folder first.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-work-concurrency-")));
const mediaDir = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = mediaDir;
fs.mkdirSync(mediaDir, { recursive: true });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { setSettings } = await import("../config.js");
const { setTranscriptionMaxConcurrentForTests } = await import("./runtime.js");
const { transcriptionWork, WorkRunner, WorkStore } = await import("./work.js");
const { whisperWait } = await import("./backend-wait.js");
const { transcribeWithWhisper } = await import("../youtube/whisper.js");
const { beginTranscriptionRun, endTranscriptionRun, inFlightTranscriptions } = await import("./in-flight.js");
const { dependencyRetryDelayMs } = await import("../dependency-unavailable.js");

const RESULT = { type: "result", ok: true, content: "1\n00:00:01,000 --> 00:00:02,000\nHi\n", segments: 1 };
const PROGRESS = { type: "progress", pct: 10, processedSeconds: 1, totalSeconds: 10 };

/**
 * A Whisper backend that holds every upload open until the test finishes it,
 * and records how many it held at once. With `capacity` set it answers
 * 503 backend_busy to an upload beyond that many. An upload of `crashOn`
 * takes the backend down, as a file that crashes it would.
 */
async function fakeBackend() {
  const reserve = net.createServer().listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = (reserve.address() as net.AddressInfo).port;
  reserve.close();
  await once(reserve, "close");
  const held: Array<{ file: string; res: http.ServerResponse }> = [];
  const state = {
    capacity: Number.POSITIVE_INFINITY,
    most: 0,
    uploads: [] as string[],
    busy: 0,
    crashOn: null as string | null,
  };
  let server: http.Server | null = null;
  async function down() {
    if (!server) return;
    const closing = server;
    server = null;
    held.length = 0;
    closing.closeAllConnections();
    closing.close();
    await once(closing, "close");
  }
  const handler: http.RequestListener = async (req, res) => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(chunk as Buffer);
    } catch {
      return; // A cancelled run hung up mid-upload.
    }
    if (req.url?.startsWith("/health")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", authRequired: false, tokenAccepted: null }));
      return;
    }
    if (!req.url?.startsWith("/transcribe/upload")) {
      res.writeHead(404).end();
      return;
    }
    const file = /filename="([^"]+)"/.exec(Buffer.concat(chunks).toString("latin1"))?.[1] ?? "?";
    if (held.length >= state.capacity) {
      state.busy += 1;
      const busy = { detail: { code: "backend_busy", message: "Whisper backend is busy" } };
      res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "30" }).end(JSON.stringify(busy));
      return;
    }
    state.uploads.push(file);
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    held.push({ file, res });
    // A run that hung up is no longer held.
    res.on("close", () => {
      const index = held.findIndex((entry) => entry.res === res);
      if (index >= 0) held.splice(index, 1);
    });
    state.most = Math.max(state.most, held.length);
    if (file === state.crashOn) void down();
  };
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    held: () => held.map((entry) => entry.file),
    /** Finishes the oldest held upload, or the one for `file`. */
    finish(file?: string) {
      const index = file ? held.findIndex((entry) => entry.file === file) : 0;
      assert.ok(index >= 0, `an upload of ${file} is held`);
      const [entry] = held.splice(index, 1);
      entry.res.end(`${JSON.stringify(RESULT)}\n`);
    },
    /** Ends every held upload without an answer. */
    drop() {
      for (const entry of held.splice(0)) entry.res.destroy();
    },
    reportProgress() {
      for (const entry of held) entry.res.write(`${JSON.stringify(PROGRESS)}\n`);
    },
    up: async () => {
      if (server) return;
      server = http.createServer(handler).listen(port, "127.0.0.1");
      await once(server, "listening");
    },
    down,
  };
}

const backend = await fakeBackend();
await backend.up();
after(() => {
  backend.down();
  setTranscriptionMaxConcurrentForTests(1);
});

afterEach(async () => {
  transcriptionWork.cancelAll();
  whisperWait.leave("transcription");
  await transcriptionWork.idle();
  backend.drop();
  await backend.up();
  Object.assign(backend.state, { capacity: Number.POSITIVE_INFINITY, most: 0, uploads: [], busy: 0, crashOn: null });
});

let videos = 0;
function video(): string {
  videos += 1;
  const file = path.join(mediaDir, `Talk ${videos}.mkv`);
  fs.writeFileSync(file, "video");
  return file;
}

function configure(maxConcurrent: number) {
  setSettings({
    transcription_enabled: "1",
    transcription_backend_url: backend.url,
    transcription_audio_only_upload: "0",
    gpu_shared: "0",
  });
  setTranscriptionMaxConcurrentForTests(maxConcurrent);
}

function queue(count: number): string[] {
  const items = transcriptionWork.store.enqueue(
    Array.from({ length: count }, () => ({
      kind: "file" as const,
      input: video(),
      request: { postAction: "transcribe_only", outputFormat: "srt" },
    })),
  );
  transcriptionWork.start();
  return items.map((item) => item.id);
}

// Polls on setImmediate, so it still works in a test that mocks setTimeout.
async function until(predicate: () => boolean, what: string) {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`never: ${what}`);
}

// A run held by a missing fix would otherwise keep the suite open forever.
const LIMIT = { timeout: 15_000 };
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
const status = (id: string) => transcriptionWork.store.get(id)?.status;
const named = (id: string) => path.basename(transcriptionWork.store.get(id)?.input ?? "");
const statuses = (ids: string[]) => ids.map(status);

test("with a limit of 2, queued work runs 2 at once and never 3, first in first out", LIMIT, async () => {
  configure(2);
  const ids = queue(5);
  await until(() => backend.held().length === 2, "2 uploads at once");
  await settle();
  assert.deepEqual(statuses(ids), ["running", "running", "queued", "queued", "queued"]);
  assert.deepEqual(backend.held().sort(), [named(ids[0]), named(ids[1])].sort());

  backend.finish(named(ids[1]));
  await until(() => backend.held().includes(named(ids[2])), "the next queued item takes the free place");
  // Release one slot at a time. A slow probe must not give two jobs a
  // chance to reach the backend together and obscure queue admission order.
  for (const next of ids.slice(3)) {
    backend.finish();
    await until(() => backend.held().includes(named(next)), "the oldest queued item takes the free place");
  }
  backend.finish();
  backend.finish();
  await until(() => ids.every((id) => status(id) === "succeeded"), "all succeed");
  assert.equal(backend.state.most, 2, "never more than 2 uploads at once");
  // The first two start together, so they may reach the backend in either order.
  const inStartOrder = (names: string[]) => [...names.slice(0, 2).sort(), ...names.slice(2)];
  assert.deepEqual(inStartOrder(backend.state.uploads), inStartOrder(ids.map(named)), "uploads start in queue order");
});

test("a YouTube transcription and queued work together stay within the limit", LIMIT, async () => {
  configure(2);
  const youtube = transcribeWithWhisper({ mediaPath: video(), language: "en" }, () => {});
  await until(() => backend.held().length === 1, "the YouTube run uploads");
  const ids = queue(3);
  await until(() => backend.held().length === 2, "one queued item joins the YouTube run");
  await settle();
  assert.equal(backend.held().length, 2, "the YouTube run and one queued item, no more");
  assert.equal(backend.state.most, 2);

  backend.finish();
  await youtube;
  await until(() => backend.held().length === 2, "a second queued item takes the YouTube run's place");
  backend.finish();
  backend.finish();
  await until(() => backend.held().length === 1, "the last queued item runs");
  backend.finish();
  await until(() => ids.every((id) => status(id) === "succeeded"), "all succeed");
  assert.equal(backend.state.most, 2);
});

test(
  "cancelling one running item frees its place for the next; cancel all stops every running item",
  LIMIT,
  async () => {
    configure(2);
    const ids = queue(4);
    await until(() => backend.held().length === 2, "2 run");
    assert.equal(transcriptionWork.cancel(ids[0]), true);
    await until(() => status(ids[2]) === "running", "the next queued item starts");
    assert.equal(status(ids[0]), "cancelled");
    assert.equal(status(ids[1]), "running", "the other running item keeps running");

    assert.equal(transcriptionWork.cancelAll(), 3);
    await transcriptionWork.idle();
    assert.deepEqual(statuses(ids), ["cancelled", "cancelled", "cancelled", "cancelled"]);
  },
);

test("an item that waits for a place a YouTube run holds can be cancelled at once", LIMIT, async () => {
  configure(1);
  const youtube = transcribeWithWhisper({ mediaPath: video(), language: "en" }, () => {});
  await until(() => backend.held().length === 1, "the YouTube run uploads");
  const [id] = queue(1);
  const input = transcriptionWork.store.get(id)?.input ?? "";
  await until(() => inFlightTranscriptions.has(input), "the item waits for the place the YouTube run holds");
  await settle();
  transcriptionWork.cancel(id);
  await transcriptionWork.idle();
  assert.equal(status(id), "cancelled");
  backend.finish();
  await youtube;
  assert.equal(backend.state.uploads.length, 1, "the cancelled item uploaded nothing");
});

test(
  "an outage with 2 running counts no loss, and the wait resumes them by itself one at a time until one succeeds",
  LIMIT,
  async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    configure(2);
    const ids = queue(3);
    await until(() => backend.held().length === 2, "2 run");
    await backend.down();
    await until(() => whisperWait.isWaiting("transcription"), "the work waits");
    await until(() => ids.slice(0, 2).every((id) => status(id) === "queued"), "both running items go back");
    await transcriptionWork.idle();
    assert.deepEqual(statuses(ids), ["queued", "queued", "queued"], "nothing starts while the backend is away");
    assert.deepEqual(
      ids.map((id) => transcriptionWork.store.get(id)?.backendLosses ?? 0),
      [0, 0, 0],
      "a loss with 2 running is not charged to either",
    );

    await backend.up();
    // The longest backoff, since an earlier test's wait may carry over into this one.
    t.mock.timers.tick(dependencyRetryDelayMs(Number.POSITIVE_INFINITY));
    await until(() => backend.held().length === 1, "the wait's own ask resumes one item");
    assert.deepEqual(backend.held(), [named(ids[0])], "the oldest runs alone");
    assert.equal(status(ids[1]), "queued", "nothing runs beside it until a run succeeds");
    backend.finish();
    await until(() => backend.held().length === 2, "after a success the other two run together");
    backend.finish();
    backend.finish();
    await until(() => ids.every((id) => status(id) === "succeeded"), "all succeed");
  },
);

/**
 * Finishes each innocent upload unless the culprit runs beside it, so its crash takes them down too,
 * and asks the backend again after each crash, until no item is queued or running.
 */
async function driveCrashes(ids: string[], culprit: string) {
  const open = () => ids.some((id) => status(id) === "queued" || status(id) === "running");
  const culpritRuns = () => status(culprit) === "running";
  for (let step = 0; step < 50 && open(); step++) {
    await until(
      () =>
        backend.held().some((file) => file !== backend.state.crashOn) ||
        whisperWait.isWaiting("transcription") ||
        !open(),
      "an innocent upload or a wait",
    );
    const innocent = culpritRuns() ? undefined : backend.held().find((file) => file !== backend.state.crashOn);
    if (innocent) backend.finish(innocent);
    else if (whisperWait.isWaiting("transcription")) {
      await transcriptionWork.idle();
      await backend.up();
      transcriptionWork.start();
    }
    await settle();
  }
  assert.equal(open(), false, "every item settles");
}

test("three backend crashes with 3 files running fail at most one of them, never all three", LIMIT, async () => {
  configure(3);
  const ids = queue(3);
  for (let crash = 0; crash < 3; crash++) {
    const running = () => ids.filter((id) => status(id) === "running").length;
    await until(
      () => running() > 0 && backend.held().length === running(),
      `every running file uploads (crash ${crash})`,
    );
    await backend.down();
    await until(
      () => whisperWait.isWaiting("transcription") || ids.every((id) => status(id) !== "running"),
      "work stops",
    );
    await transcriptionWork.idle();
    await backend.up();
    transcriptionWork.start();
  }
  await settle();
  const failed = ids.filter((id) => status(id) === "failed");
  assert.ok(failed.length <= 1, `at most the one file the crashes could be blamed on fails, got ${failed.length}`);
});

test(
  "a file that brings the backend down every time fails after 3 losses running alone; the others succeed",
  LIMIT,
  async () => {
    configure(3);
    const ids = queue(3);
    backend.state.crashOn = named(ids[1]);
    await driveCrashes(ids, ids[1]);
    assert.deepEqual(statuses(ids), ["succeeded", "failed", "succeeded"]);
    assert.match(transcriptionWork.store.get(ids[1])?.error ?? "", /went away 3 times/);
  },
);

test(
  "a file queued again while its cancelled run winds down waits for that run instead of failing",
  LIMIT,
  async () => {
    configure(2);
    const dir = fs.mkdtempSync(path.join(root, "requeue-"));
    let release = () => {};
    const windDown = new Promise<void>((resolve) => {
      release = resolve;
    });
    let runs = 0;
    // Holds the file's in-flight entry as executeWork does; the first run takes a while to stop after its cancel.
    const runner = new WorkRunner(new WorkStore(path.join(dir, "work.json")), async (item, _onProgress, signal) => {
      const controller = beginTranscriptionRun(item.input);
      try {
        runs += 1;
        if (runs === 1) {
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          await windDown;
          throw new Error("Transcription cancelled");
        }
        return { outputPath: `${item.input}.srt` };
      } finally {
        endTranscriptionRun(item.input, controller);
      }
    });
    const input = video();
    const [first] = runner.store.enqueue([{ kind: "file", input, request: {} }]);
    runner.start();
    await until(() => runs === 1, "the first run starts");
    runner.cancel(first.id);
    const [again] = runner.store.enqueue([{ kind: "file", input, request: {} }]);
    runner.start();
    await settle();
    assert.equal(runner.store.get(again.id)?.status, "queued", "it waits while the cancelled run winds down");
    release();
    await runner.idle();
    assert.equal(runner.store.get(again.id)?.status, "succeeded", runner.store.get(again.id)?.error);
    assert.equal(runner.store.get(first.id)?.status, "cancelled");
  },
);

test(
  "a backend busy for the second item keeps it waiting without a loss, and it runs once the first ends",
  LIMIT,
  async () => {
    configure(2);
    backend.state.capacity = 1;
    const ids = queue(2);
    await until(() => whisperWait.isWaiting("transcription"), "the second item waits");
    assert.equal(whisperWait.status()?.cause, "busy");
    // Both start at once and each measures its media first, so either can reach the backend first.
    const first = ids.find((id) => status(id) === "running") ?? "";
    const second = ids.find((id) => id !== first) ?? "";
    assert.equal(status(second), "queued");
    assert.equal(transcriptionWork.store.get(second)?.backendLosses ?? 0, 0);

    backend.finish();
    await until(() => status(first) === "succeeded", "the first succeeds");
    await until(() => backend.held().length === 1, "the second runs once the first frees the backend");
    backend.finish();
    await until(() => status(second) === "succeeded", "the second succeeds");
    assert.equal(whisperWait.isWaiting(), false);
  },
);

test("lowering the limit lets running items finish and starts fewer; raising it starts more", LIMIT, async () => {
  configure(2);
  const ids = queue(6);
  await until(() => backend.held().length === 2, "2 run");
  configure(1);
  backend.finish();
  await settle();
  assert.equal(backend.held().length, 1, "the other running item finishes; no new one starts beside it");
  backend.finish();
  await until(() => backend.held().length === 1, "one runs under the lower limit");
  await settle();
  assert.equal(backend.held().length, 1);

  configure(3);
  backend.reportProgress();
  await until(() => backend.held().length === 3, "a raised limit starts more without waiting for a run to end");
  for (let i = 0; i < 3; i++) backend.finish();
  await until(() => backend.held().length === 1, "the last item runs");
  backend.finish();
  await until(() => ids.every((id) => status(id) === "succeeded"), "all succeed");
  assert.equal(backend.state.most, 3);
});
