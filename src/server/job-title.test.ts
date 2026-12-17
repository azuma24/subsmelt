import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  addJob,
  chatCompletion,
  config,
  db,
  mediaDir,
  moduleFetch,
  queue,
  splitSrt,
  taskId,
  useConnections,
  useHoldingFetch,
  waitFor,
} from "./queue-split-harness.js";
import { api, preview, useLlm, useTranslatedJob } from "./queue-review-harness.js";
import { FAKE_TITLE, streamable } from "./translator/streaming-chat-fixture.js";

const TITLE_PROMPT = "Translate the following movie or series title";

/** Answers title requests with `title` (or fails them while `down`) and counts them; the rest go to the queue's fake. */
function useTitleLlm(t: TestContext, title: string) {
  const asked = { count: 0, down: false };
  const translating = globalThis.fetch;
  globalThis.fetch = streamable(
    (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const system = String(body.messages?.find((m: { role: string }) => m.role === "system")?.content ?? "");
      if (!system.includes(TITLE_PROMPT)) return translating(input, init);
      asked.count += 1;
      if (asked.down) return new Response("{}", { status: 500 });
      return chatCompletion(title);
    }) as typeof fetch,
    { titles: "pass" },
  );
  t.after(() => {
    globalThis.fetch = translating;
  });
  return asked;
}

/** What a translation made before titles came with every translation left: no title saved. */
const forgetTitles = (outputPath: string) =>
  fs.rmSync(path.join(path.dirname(outputPath), ".subsmelt_titles.json"), { force: true });

const askTitle = (job: number) => api<{ title?: string; error?: string }>("POST", `/api/jobs/${job}/title`);

test("preview shows a saved title before the first chunk finishes, without asking for it again", async (t) => {
  const held = useHoldingFetch(t);
  const { job, outputPath } = useJobIntoNewFolder(t, "Live");
  const dir = path.dirname(outputPath);
  fs.mkdirSync(dir);
  const run = queue.processQueue();
  try {
    await waitFor(() => held.length > 0 && fs.existsSync(path.join(dir, ".subsmelt_titles.json")), "the early title");
    assert.equal(db.getJob(job)?.status, "translating");
    assert.equal((await preview(job)).translatedTitle, FAKE_TITLE);
    assert.equal((await askTitle(job)).status, 409);
    held[0].answer();
    await run;
    const finished = await preview(job);
    assert.equal(finished.translatedTitle, FAKE_TITLE);
    assert.equal("completedLines" in finished, false);
  } finally {
    queue.requestStop();
    await run;
  }
});

test("an older translation's preview gets its title translated once, then saved for every later preview", async (t) => {
  useLlm(t, () => []);
  const { job, outputPath } = await useTranslatedJob(t);
  forgetTitles(outputPath);
  const llm = useTitleLlm(t, "Título traducido");
  assert.equal((await preview(job)).translatedTitle, null, "no title is saved yet");

  assert.deepEqual(await askTitle(job), { status: 200, body: { title: "Título traducido" } });
  assert.equal((await preview(job)).translatedTitle, "Título traducido");
  assert.deepEqual(await askTitle(job), { status: 200, body: { title: "Título traducido" } });
  assert.equal(llm.count, 1, "the saved title is not asked for again");
});

test("a title the LLM cannot give is reported, and nothing is saved", async (t) => {
  useLlm(t, () => []);
  const { job, outputPath } = await useTranslatedJob(t);
  forgetTitles(outputPath);
  const llm = useTitleLlm(t, "unused");
  llm.down = true;

  assert.equal((await askTitle(job)).status, 502);
  assert.equal((await preview(job)).translatedTitle, null);
});

test("an unfinished translation has no title to ask for", async (t) => {
  const job = addJob({ srtExists: true, outputExists: false });
  t.after(() => db.deleteJob(job));
  assert.equal((await askTitle(job)).status, 409);
  assert.equal("translatedTitle" in (await preview(job)), false);
});

test("a translation into a task whose language the upgrade could not recover gets no title, and the LLM is not asked", async (t) => {
  const llm = useTitleLlm(t, "unused");
  const sqlite = (await import("./db.js")).default;
  sqlite
    .prepare(
      "INSERT INTO tasks (id, source_lang, target_lang, output_pattern, lang_code, enabled, restored, created_at) VALUES (940, 'Automatic', 'Restored task 940 (t940)', '{{name}}.t940.srt', 't940', 0, 1, '2026-01-01T00:00:00.000Z')",
    )
    .run();
  const job = Number(
    db.createJob({
      task_id: 940,
      srt_path: "/media/a.srt",
      output_path: "/media/a.t940.srt",
      video_path: null,
      status: "done",
    }).lastInsertRowid,
  );
  t.after(() => {
    db.deleteJob(job);
    sqlite.prepare("DELETE FROM tasks WHERE id = 940").run();
  });

  const answer = await askTitle(job);
  assert.equal(answer.status, 409);
  assert.match(String(answer.body.error), /restored|language/i);
  assert.equal(llm.count, 0);
});

/** A job whose output goes into a folder that does not exist yet, as an output pattern with a subfolder makes. */
function useJobIntoNewFolder(t: TestContext, folder: string): { job: number; outputPath: string } {
  config.setSetting("review_pass", "off");
  useConnections("single", [
    { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
  ]);
  const srtPath = path.join(mediaDir!, `${folder}.srt`);
  const outputPath = path.join(mediaDir!, folder, `${folder}.spa.srt`);
  fs.writeFileSync(srtPath, splitSrt(3), "utf8");
  const job = Number(
    db.createJob({ task_id: Number(taskId), srt_path: srtPath, output_path: outputPath, video_path: null })
      .lastInsertRowid,
  );
  t.after(() => db.deleteJob(job));
  return { job, outputPath };
}

test("a translation into a folder the lines have yet to make still gets its title, once the folder is there", async (t) => {
  useLlm(t, () => []);
  const { job, outputPath } = useJobIntoNewFolder(t, "Subs-new");

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done");
  const titles = JSON.parse(fs.readFileSync(path.join(path.dirname(outputPath), ".subsmelt_titles.json"), "utf8"));
  assert.deepEqual(Object.values(titles.titles), [{ spa: FAKE_TITLE }]);
});

test("a translation that fails ends its title request before it lets the connection go", async (t) => {
  const { job } = useJobIntoNewFolder(t, "Subs-failing");
  fs.mkdirSync(path.join(mediaDir!, "Subs-failing"), { recursive: true });
  let titleEnded = false;
  globalThis.fetch = streamable(
    (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith("/models"))
        return new Response('{"data":[]}', { status: 200 });
      if (!String(init?.body ?? "").includes(TITLE_PROMPT))
        return new Response('{"error":"bad request"}', { status: 400 });
      // The title waits until it is called off.
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => {
          titleEnded = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }),
      );
    }) as typeof fetch,
    { titles: "pass" },
  );
  t.after(() => {
    globalThis.fetch = moduleFetch;
  });

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "error");
  assert.equal(titleEnded, true);
});
