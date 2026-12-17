import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import {
  addJob,
  chatCompletion,
  config,
  db,
  moduleFetch,
  queue,
  splitSrt,
  useConnections,
  useRawChat,
  waitFor,
} from "./queue-split-harness.js";
import { savedJobTitle } from "./queue/titles.js";
import { streamable } from "./translator/streaming-chat-fixture.js";

const connections = ["a", "b"].map((id, order) => ({
  id,
  label: id,
  provider: "local",
  model: "m",
  endpoint: `http://${id}.test/v1`,
  order,
}));

test("a fallback job retries its failed title on the connection that translated its subtitles", async (t) => {
  useConnections("fallback", connections);
  config.setSetting("llm_split_file", "0");
  const id = addJob({ srtExists: true, outputExists: false });
  const job = db.getJob(id)!;
  fs.writeFileSync(job.srt_path, splitSrt(2));
  const titleHosts: string[] = [];
  useRawChat(
    t,
    (host, system) => {
      if (system.includes("subtitle content analyst")) return chatCompletion("Summary.");
      if (host === "a.test") throw new Error("ECONNREFUSED");
      return null;
    },
    titleHosts,
  );
  t.after(() => db.deleteJob(id));

  await queue.processQueue([id]);

  assert.equal(db.getJob(id)?.status, "done");
  assert.deepEqual(titleHosts, ["a.test", "b.test"]);
  assert.equal(savedJobTitle(job, "spa"), "Translated Title");
});

test("Stop aborts skipped-job title repair and the next run can repair titles", async (t) => {
  useConnections("single", [connections[0]]);
  const ids = [addJob({ srtExists: true, outputExists: true }), addJob({ srtExists: true, outputExists: true })];
  const requests: { signal: AbortSignal | null | undefined; answer: () => void }[] = [];
  globalThis.fetch = streamable(
    (async (_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((resolve, reject) => {
        requests.push({ signal: init?.signal, answer: () => resolve(chatCompletion("Repaired Title")) });
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
          once: true,
        });
      });
    }) as typeof fetch,
    { titles: "pass" },
  );
  let run = queue.processQueue(ids);
  t.after(async () => {
    queue.requestStop();
    for (const request of requests) request.answer();
    await run;
    globalThis.fetch = moduleFetch;
    for (const id of ids) db.deleteJob(id);
  });
  await waitFor(() => requests.length === 1, "the skipped job's title request");
  assert.deepEqual(queue.getActiveJobIds(), []);
  assert.equal(queue.isQueueRunning(), true);

  queue.requestStop();

  assert.equal(requests[0].signal?.aborted, true, "Stop aborts the in-flight title repair");
  await run;
  assert.equal(queue.isQueueRunning(), false);
  assert.equal(requests.length, 1);
  for (const id of ids) {
    assert.equal(db.getJob(id)?.status, "skipped");
    assert.equal(savedJobTitle(db.getJob(id)!, "spa"), null);
    db.updateJob(id, { status: "pending" });
  }

  run = queue.processQueue(ids);
  await waitFor(() => requests.length === 2, "a fresh title repair after Stop");
  assert.equal(requests[1].signal?.aborted, false);
  requests[1].answer();
  await waitFor(() => requests.length === 3, "the second skipped job's title request");
  requests[2].answer();
  await run;
  for (const id of ids) assert.equal(savedJobTitle(db.getJob(id)!, "spa"), "Repaired Title");
});
