import "../scratch-state.fixtures.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-convert-wait-"));
process.env.CONVERT_BATCH_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { CONNECTION_LOSS_LIMIT, ConvertBatchStore } = await import("./batches.js");
const { DependencyUnavailableError } = await import("../dependency-unavailable.js");
const { DependencyWait } = await import("../dependency-wait.js");

const MINUTE_MS = 60_000;
const subtitle = (name: string) => ({ name, content: "1\n00:00:01,000 --> 00:00:02,000\nHi\n", skip: false });
const translating = (names: string[]) => ({
  files: names.map(subtitle),
  targetFormat: "srt",
  translate: true,
  targetLang: "German",
  targetCode: "de",
});

async function turns() {
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** A Convert batch store whose translation needs an LLM the test switches on and off, with a fake clock. */
function rig(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  for (const entry of fs.readdirSync(root)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
  /** `answersAsks`: a host that answers the wait's ask but drops the translation, as one that fails only under load. */
  const llm = {
    up: false,
    answersAsks: false,
    itemError: false,
    translated: [] as string[],
    /** Files translated before every connection goes away. */
    dropAfter: Number.POSITIVE_INFINITY,
    /** Holds each translation until the test lets it finish. */
    gate: null as Promise<void> | null,
  };
  const wait = new DependencyWait("llm", async () =>
    llm.up || llm.answersAsks
      ? { answered: true }
      : { answered: false, cause: "refused", error: "connect ECONNREFUSED 10.0.0.5:1234" },
  );
  const store = new ConvertBatchStore(
    async (input, options) => {
      if (!options.translate) return input.content;
      if (!llm.up)
        throw new DependencyUnavailableError("No LLM connection can be reached", {
          cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:1234"), { code: "ECONNREFUSED" }),
        });
      if (llm.itemError) throw new Error("The model refused the file");
      if (llm.gate) await llm.gate;
      llm.translated.push(input.name);
      if (llm.translated.length >= llm.dropAfter) llm.up = false;
      return input.content;
    },
    undefined,
    wait,
  );
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      t.mock.timers.tick(MINUTE_MS);
      await turns();
    }
  };
  return { store, wait, llm, minutes };
}

test("a translating batch waits for an LLM connection instead of failing its files, and finishes once one answers", async (t) => {
  const { store, wait, llm, minutes } = rig(t);
  const id = store.create(translating(["a.srt", "b.srt"]));
  await turns();
  assert.equal(store.get(id)?.status, "waiting_connection");
  assert.deepEqual(
    store.get(id)?.files.map((file) => file.status),
    ["pending", "pending"],
  );
  assert.deepEqual([wait.status()?.engines, wait.status()?.cause], [["convert"], "refused"]);

  const other = store.create(translating(["c.srt"]));
  await turns();
  assert.equal(store.get(other)?.status, "waiting_connection", "a later batch joins the wait without failing a file");

  await minutes(8);
  assert.equal(store.get(id)?.status, "waiting_connection");
  llm.up = true;
  await minutes(10);
  assert.equal(store.get(id)?.status, "done");
  assert.equal(store.get(other)?.status, "done");
  assert.deepEqual(llm.translated.sort(), ["a.srt", "b.srt", "c.srt"]);
  assert.equal(wait.status(), null);
});

test("a batch that only converts runs while translating batches wait", async (t) => {
  const { store } = rig(t);
  const waiting = store.create(translating(["a.srt"]));
  await turns();
  const converting = store.create({ files: [subtitle("b.srt")], targetFormat: "vtt", translate: false });
  await turns();
  assert.equal(store.get(waiting)?.status, "waiting_connection");
  assert.equal(store.get(converting)?.status, "done");
});

test("an error the model answers about the file fails that file, as before", async (t) => {
  const { store, wait, llm } = rig(t);
  llm.up = true;
  llm.itemError = true;
  const id = store.create(translating(["a.srt"]));
  await turns();
  assert.equal(store.get(id)?.status, "done");
  assert.equal(store.get(id)?.files[0].status, "error");
  assert.match(store.get(id)?.files[0].error ?? "", /refused the file/);
  assert.equal(wait.status(), null);
});

test(`a file that loses every connection ${CONNECTION_LOSS_LIMIT} times fails instead of waiting without end`, async (t) => {
  const { store, wait, llm } = rig(t);
  const id = store.create(translating(["a.srt"]));
  await turns();
  await wait.askNow();
  await turns();
  assert.equal(store.get(id)?.status, "waiting_connection", "an ask that finds no connection does not cost a loss");
  llm.answersAsks = true;
  for (let loss = 1; loss < CONNECTION_LOSS_LIMIT; loss++) {
    assert.equal(store.get(id)?.files[0].losses, loss);
    await wait.askNow();
    await turns();
  }
  assert.equal(store.get(id)?.status, "done");
  assert.match(store.get(id)?.files[0].error ?? "", /No LLM connection can be reached/);
});

test("a long outage shows its cause and notifies once", async (t) => {
  const { store, wait, minutes } = rig(t);
  store.create(translating(["a.srt"]));
  await turns();
  await minutes(60);
  const noticeAt = wait.status()?.noticeAt;
  assert.ok(noticeAt, "notified after 30 minutes of the outage");
  assert.match(wait.status()?.lastError ?? "", /ECONNREFUSED 10\.0\.0\.5:1234/);
  await minutes(120);
  assert.equal(wait.status()?.noticeAt, noticeAt, "notified once");
});

test("cancelling a batch that waits for a connection leaves the wait and frees its place, as it kept no output", async (t) => {
  const { store, wait } = rig(t);
  const id = store.create(translating(["a.srt", "b.srt"]));
  await turns();
  assert.equal(store.get(id)?.status, "waiting_connection");

  assert.equal(store.cancel(id), "removed");
  assert.equal(store.get(id), null);
  assert.deepEqual(store.list(), []);
  assert.equal(wait.status(), null, "nothing is left waiting, so the band no longer shows the wait");
});

test("cancelling a waiting batch keeps the files it finished and drops the rest", async (t) => {
  const { store, wait, llm } = rig(t);
  llm.up = true;
  llm.dropAfter = 1;
  const id = store.create(translating(["a.srt", "b.srt"]));
  await turns();
  assert.equal(store.get(id)?.status, "waiting_connection");
  const other = store.create(translating(["c.srt"]));
  await turns();

  assert.equal(store.cancel(id), "cancelled");
  assert.equal(store.get(id)?.status, "done");
  assert.deepEqual(
    store.get(id)?.files.map((file) => file.status),
    ["done", "cancelled"],
  );
  assert.equal(store.output(id, 0)?.name, "a.de.srt");
  assert.deepEqual(wait.status()?.engines, ["convert"], "the other batch still waits");
  assert.equal(store.cancel(id), null, "a finished batch has nothing to cancel");
  assert.equal(store.cancel(other), "removed");
  assert.equal(wait.status(), null);
});

test("cancelling a batch while a file translates keeps that file once it finishes and runs no other", async (t) => {
  const { store, llm } = rig(t);
  llm.up = true;
  let finish = () => {};
  llm.gate = new Promise((resolve) => {
    finish = resolve;
  });
  const id = store.create(translating(["a.srt", "b.srt"]));
  await turns();
  assert.equal(store.get(id)?.status, "running");

  assert.equal(store.cancel(id), "cancelled");
  finish();
  await turns();
  assert.equal(store.get(id)?.status, "done");
  assert.deepEqual(
    store.get(id)?.files.map((file) => file.status),
    ["done", "cancelled"],
  );
  assert.deepEqual(llm.translated, ["a.srt"]);
});
