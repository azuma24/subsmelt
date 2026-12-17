import "../scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-convert-test-"));
process.env.CONVERT_BATCH_DIR = root;
const { ConvertBatchStore, MAX_BATCH_FILES, MAX_BATCH_FILE_BYTES, BATCH_TTL_MS } = await import("./batches.js");
test("default storage avoids config and explicit override wins", async () => {
  const { convertBatchRoot } = await import("./batches.js");
  assert.equal(
    convertBatchRoot({ CONFIG_DIR: "/private/config", DATA_DIR: "/private/data" }),
    "/private/data/convert-batches",
  );
  assert.equal(
    convertBatchRoot({ DATA_DIR: "/private/data", CONVERT_BATCH_DIR: "/secure/batches" }),
    "/secure/batches",
  );
});
const file = (name = "a.srt") => ({ name, content: "1\n00:00:01,000 --> 00:00:02,000\nHi\n", skip: false });
const request = (files = [file()]) => ({ files, targetFormat: "vtt", translate: false });
const wait = async (store: InstanceType<typeof ConvertBatchStore>, id: string) => {
  for (let i = 0; i < 100; i++) {
    if (store.get(id)?.status === "done") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("batch did not settle");
};

test("disconnect does not abort; output survives reconnect, restart and rejects arbitrary paths", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = new ConvertBatchStore(async (input) => {
    await gate;
    return input.content;
  });
  const id = store.create(request());
  assert.equal(store.get(id)?.files[0].status, "working");
  // No request/response object is held by the worker; reconnect is a fresh lookup.
  release();
  await wait(store, id);
  const reopened = new ConvertBatchStore(async () => {
    throw new Error("Already finished");
  });
  assert.equal(reopened.output(id, 0)?.content.toString(), file().content);
  assert.equal(reopened.output("../../etc/passwd", 0), null);
  assert.equal(reopened.output(id, -1), null);
  assert.equal(reopened.output(id, 1), null);
  assert.equal(reopened.get("not-an-id"), null);
});

test("unfinished work resumes after restart, completed files are not repeated; failures isolated", async () => {
  const initial = new ConvertBatchStore(async (input) => {
    if (input.name === "bad.srt") throw new Error("bad cue");
    return input.content;
  });
  const id = initial.create(request([file("ok.srt"), file("bad.srt")]));
  await wait(initial, id);
  assert.deepEqual(
    initial.get(id)?.files.map((f) => f.status),
    ["done", "error"],
  );
  assert.equal(initial.output(id, 1), null);
  const dir = path.join(root, id);
  const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
  job.status = "running";
  job.finishedAt = undefined;
  job.files[1].status = "working";
  fs.writeFileSync(path.join(dir, "input-1"), file("bad.srt").content);
  fs.writeFileSync(
    path.join(dir, "inputs.json"),
    JSON.stringify([file("ok.srt"), file("bad.srt")].map(({ name, skip }) => ({ name, skip }))),
  );
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job));
  let calls = 0;
  const resumed = new ConvertBatchStore(async () => {
    calls++;
    return "recovered";
  });
  await wait(resumed, id);
  assert.equal(calls, 1);
  assert.deepEqual(
    resumed.get(id)?.files.map((f) => f.status),
    ["done", "done"],
  );
  assert.equal(resumed.output(id, 1)?.content.toString(), "recovered");
});

test("bounds, expiry, and symlink output access", async () => {
  const store = new ConvertBatchStore(async (input) => input.content);
  assert.throws(() => store.create(request(Array.from({ length: MAX_BATCH_FILES + 1 }, () => file()))), /File count/);
  assert.throws(
    () => store.create(request([{ ...file(), content: "x".repeat(MAX_BATCH_FILE_BYTES + 1) }])),
    /size limit/,
  );
  assert.throws(() => store.create(request([{ ...file(), name: "a/../../bad.srt" }])), /Invalid file|Invalid/);
  const id = store.create(request());
  await wait(store, id);
  const output = path.join(root, id, "output-0");
  fs.rmSync(output);
  fs.symlinkSync(path.join(root, id, "job.json"), output);
  assert.equal(store.output(id, 0), null);
  const job = JSON.parse(fs.readFileSync(path.join(root, id, "job.json"), "utf8"));
  job.finishedAt = Date.now() - BATCH_TTL_MS - 1;
  fs.writeFileSync(path.join(root, id, "job.json"), JSON.stringify(job));
  assert.equal(store.get(id), null);
  new ConvertBatchStore(async () => "");
  assert.equal(fs.existsSync(path.join(root, id)), false);
});

test("a second batch created while a worker is busy runs without a minute-long wait", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = new ConvertBatchStore(async (input) => {
    if (input.name === "first.srt") await gate;
    return input.content;
  });
  const first = store.create(request([file("first.srt")]));
  const second = store.create(request([file("second.srt")]));
  release();
  await wait(store, first);
  await wait(store, second);
  assert.ok(store.output(second, 0));
});

test("oversized generated output is discarded without blocking following files", async () => {
  const store = new ConvertBatchStore(async (input) =>
    input.name === "huge.srt" ? "x".repeat(MAX_BATCH_FILE_BYTES + 1) : input.content,
  );
  const id = store.create(request([file("huge.srt"), file("small.srt")]));
  await wait(store, id);
  assert.deepEqual(
    store.get(id)?.files.map((entry) => entry.status),
    ["error", "done"],
  );
  assert.equal(store.output(id, 0), null);
  assert.ok(store.output(id, 1));
  const dir = path.join(root, id);
  assert.equal(fs.existsSync(path.join(dir, "input-0")), false);
  assert.equal(fs.existsSync(path.join(dir, "input-1")), false);
});

test("active batches remain visible past TTL; long names retain their extension", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = new ConvertBatchStore(async (input) => {
    await gate;
    return input.content;
  });
  const id = store.create(request([file(`${"x".repeat(210)}.srt`)]));
  const dir = path.join(root, id);
  const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
  job.createdAt = Date.now() - BATCH_TTL_MS - 1000;
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job));
  assert.equal(store.get(id)?.files[0].name.endsWith(".srt"), true);
  assert.equal(store.get(id)?.files[0].name.length, 180);
  assert.equal(
    store.list().some((entry) => entry.id === id),
    true,
  );
  assert.equal(fs.existsSync(dir), true);
  release();
  await wait(store, id);
  assert.ok(store.output(id, 0));
});

test("persisted result survives interruption before input cleanup", async () => {
  const store = new ConvertBatchStore(async (input) => input.content);
  const id = store.create(request());
  await wait(store, id);
  const dir = path.join(root, id);
  fs.writeFileSync(path.join(dir, "input-0"), file().content);
  const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
  job.status = "running";
  delete job.finishedAt;
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job));
  const resumed = new ConvertBatchStore(async () => {
    throw new Error("Completed output reprocessed");
  });
  await wait(resumed, id);
  assert.ok(resumed.output(id, 0));
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test("starting the batch engine twice reuses one store and one sweep timer", async (t) => {
  const { startConvertBatches } = await import("./batches.js");
  const intervals = t.mock.method(globalThis, "setInterval");
  const first = startConvertBatches();
  const second = startConvertBatches();
  assert.equal(second, first);
  assert.equal(intervals.mock.callCount(), 1);
});
