import test, { after, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

// config.ts, scanner.ts and transcription/work.ts read these at import, so point them at a scratch folder first.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-work-wait-")));
const mediaDir = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = mediaDir;
fs.mkdirSync(mediaDir, { recursive: true });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { setSettings } = await import("../config.js");
const { transcriptionWork, WorkRunner, WorkStore } = await import("./work.js");
const { BACKEND_LOSS_LIMIT, whisperWait } = await import("./backend-wait.js");
const { DependencyUnavailableError } = await import("../dependency-unavailable.js");
const { DependencyWait } = await import("../dependency-wait.js");
const { DEPENDENCY_NOTICE_AFTER_MS } = await import("../../shared/dependency-wait.js");

type Mode = "ok" | "proxy" | "auth" | "item-error" | "drop" | "busy";

/** A Whisper backend on a fixed port that the test can take down, put behind a failing proxy, or bring back. */
async function fakeBackend() {
  const reserve = net.createServer().listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = (reserve.address() as net.AddressInfo).port;
  reserve.close();
  await once(reserve, "close");
  const state = { mode: "ok" as Mode, uploads: 0, requests: [] as string[] };
  let server: http.Server | null = null;
  const handler: http.RequestListener = async (req, res) => {
    for await (const _ of req);
    state.requests.push(`${req.method} ${req.url}`);
    if (state.mode === "proxy") {
      res.writeHead(502, { "Content-Type": "text/html" }).end("<html><body>502 Bad Gateway</body></html>");
      return;
    }
    if (req.url?.startsWith("/health")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      const auth = state.mode === "auth";
      res.end(JSON.stringify({ status: "ok", authRequired: auth, tokenAccepted: auth ? false : null }));
      return;
    }
    if (req.url === "/models") {
      const refused = { detail: { code: "unauthorized", message: "Invalid or missing whisper backend token" } };
      res.writeHead(state.mode === "auth" ? 401 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(state.mode === "auth" ? refused : { models: [] }));
      return;
    }
    state.uploads += 1;
    if (state.mode === "item-error") {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: { code: "no_audio", message: "The file has no audio stream" } }));
      return;
    }
    if (state.mode === "drop") {
      res.socket?.destroy();
      return;
    }
    if (state.mode === "busy") {
      const busy = {
        detail: {
          code: "backend_busy",
          message: "Whisper backend is busy; retry after the current transcription finishes",
        },
      };
      res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "30" }).end(JSON.stringify(busy));
      return;
    }
    const result = { type: "result", ok: true, content: "1\n00:00:01,000 --> 00:00:02,000\nHi\n", segments: 1 };
    res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(`${JSON.stringify(result)}\n`);
  };
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    up: async () => {
      if (server) return;
      server = http.createServer(handler).listen(port, "127.0.0.1");
      await once(server, "listening");
    },
    down: async () => {
      if (!server) return;
      server.closeAllConnections();
      server.close();
      await once(server, "close");
      server = null;
    },
  };
}

const backend = await fakeBackend();
after(() => backend.down());

afterEach(async () => {
  transcriptionWork.cancelAll();
  whisperWait.leave("transcription");
  await transcriptionWork.idle();
  backend.state.mode = "ok";
  backend.state.uploads = 0;
  backend.state.requests = [];
});

let videos = 0;
function queueVideo(): string {
  videos += 1;
  const video = path.join(mediaDir, `Episode ${videos}.mkv`);
  fs.writeFileSync(video, "video");
  setSettings({
    transcription_enabled: "1",
    transcription_backend_url: backend.url,
    transcription_audio_only_upload: "0",
  });
  const [item] = transcriptionWork.store.enqueue([
    { kind: "file", input: video, request: { postAction: "transcribe_only", outputFormat: "srt" } },
  ]);
  transcriptionWork.start();
  return item.id;
}

async function until(predicate: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`never: ${what}`);
}

const status = (id: string) => transcriptionWork.store.get(id)?.status;

test("with the backend off, queued transcription waits instead of failing, and runs once the backend answers", async () => {
  await backend.down();
  const id = queueVideo();
  await until(() => whisperWait.isWaiting("transcription"), "the work waits");
  await transcriptionWork.idle();
  assert.equal(status(id), "queued");
  assert.equal(whisperWait.status()?.cause, "refused");
  assert.match(whisperWait.status()?.lastError ?? "", /ECONNREFUSED/);
  assert.equal(backend.state.uploads, 0, "nothing was uploaded to a backend that is away");

  await backend.up();
  transcriptionWork.start();
  await until(() => status(id) === "succeeded", "the work runs");
  assert.equal(whisperWait.isWaiting(), false);
});

test("a proxy's 502 page in front of the backend reads as the backend away, with the proxy named as the cause", async () => {
  await backend.up();
  backend.state.mode = "proxy";
  const id = queueVideo();
  await until(() => whisperWait.isWaiting("transcription"), "the work waits");
  assert.equal(status(id), "queued");
  assert.equal(whisperWait.status()?.cause, "proxy");
});

test("a backend that refuses the token keeps the work waiting and shows the refused token as the cause", async () => {
  await backend.up();
  backend.state.mode = "auth";
  const id = queueVideo();
  await until(() => whisperWait.isWaiting("transcription"), "the work waits");
  assert.equal(status(id), "queued");
  assert.equal(whisperWait.status()?.cause, "auth");
  assert.match(whisperWait.status()?.lastError ?? "", /token/);
  assert.equal(backend.state.uploads, 0);
  assert.deepEqual(
    backend.state.requests.map((request) => request.replace(/\?.*/, "")),
    ["GET /health"],
    "the health answer says the token is refused, so no model list is asked for",
  );
});

test("Stop all while transcription waits leaves the wait, so the band no longer shows it", async () => {
  await backend.down();
  const id = queueVideo();
  await until(() => whisperWait.isWaiting("transcription"), "the work waits");
  await transcriptionWork.idle();
  transcriptionWork.cancelAll();
  assert.equal(status(id), "cancelled");
  assert.equal(whisperWait.isWaiting("transcription"), false);
  assert.equal(whisperWait.status(), null);
});

test("a backend busy with another transcription keeps the file waiting without counting a loss", async () => {
  await backend.up();
  backend.state.mode = "busy";
  const id = queueVideo();
  for (let round = 0; round < BACKEND_LOSS_LIMIT + 1; round++) {
    await until(() => whisperWait.isWaiting("transcription"), `round ${round} waits`);
    await transcriptionWork.idle();
    assert.equal(status(id), "queued");
    transcriptionWork.start();
  }
  await transcriptionWork.idle();
  assert.equal(whisperWait.status()?.cause, "busy");
  assert.equal(transcriptionWork.store.get(id)?.backendLosses ?? 0, 0);
  backend.state.mode = "ok";
  transcriptionWork.start();
  await until(() => status(id) === "succeeded", "the work runs once the backend is free");
});

test("an error the backend answers about the file fails the item, as before", async () => {
  await backend.up();
  backend.state.mode = "item-error";
  const id = queueVideo();
  await until(() => status(id) === "failed", "the item fails");
  assert.match(transcriptionWork.store.get(id)?.error ?? "", /no audio stream/);
  assert.equal(whisperWait.isWaiting(), false);
});

test(`a file whose run loses the backend ${BACKEND_LOSS_LIMIT} times fails instead of waiting without end`, async () => {
  await backend.up();
  backend.state.mode = "drop";
  const id = queueVideo();
  for (let loss = 1; loss < BACKEND_LOSS_LIMIT; loss++) {
    await until(
      () => whisperWait.isWaiting("transcription") && transcriptionWork.store.get(id)?.backendLosses === loss,
      `loss ${loss} waits`,
    );
    transcriptionWork.start();
  }
  await until(() => status(id) === "failed", "the item fails");
  assert.match(transcriptionWork.store.get(id)?.error ?? "", /went away 3 times/);
});

test("waiting work resumes on the backoff with no user action, and a long outage notifies once", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const dir = fs.mkdtempSync(path.join(root, "runner-"));
  const answers = { up: false, asks: 0 };
  const wait = new DependencyWait("whisper", async () => {
    answers.asks += 1;
    return answers.up ? { answered: true } : { answered: false, cause: "refused", error: "connect ECONNREFUSED" };
  });
  const runs: number[] = [];
  const runner = new WorkRunner(
    new WorkStore(path.join(dir, "work.json")),
    async () => {
      runs.push(Date.now());
      if (!answers.up) throw new DependencyUnavailableError("connect ECONNREFUSED", { dependency: "whisper" });
      return { outputPath: "/media/a.srt" };
    },
    wait,
  );
  const [item] = runner.store.enqueue([{ kind: "file", input: "/media/a.mkv", request: {} }]);
  runner.start();
  await runner.idle();
  assert.equal(runner.store.get(item.id)?.status, "queued");
  const minute = async (n: number) => {
    for (let i = 0; i < n; i++) {
      t.mock.timers.tick(60_000);
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
    }
  };
  await minute(240);
  const noticeAt = wait.status()?.noticeAt;
  assert.ok(noticeAt && noticeAt >= DEPENDENCY_NOTICE_AFTER_MS, "a notice after 30 minutes");
  assert.equal(runs.length, 1, "the item is not run again while the backend is away");
  answers.up = true;
  await minute(10);
  await runner.idle();
  assert.equal(runner.store.get(item.id)?.status, "succeeded");
  assert.equal(wait.status(), null);
});
