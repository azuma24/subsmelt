import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { streamable } from "./translator/streaming-chat-fixture.js";

// A task moved to another language must never write that language into a file named for the old one.
// config.ts, db.ts and scanner.ts read these at import, so point them at a scratch folder first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-task-language-"));
const mediaDir = path.join(root, "media");
process.env.MEDIA_DIR = mediaDir;
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
fs.mkdirSync(mediaDir);
const config = await import("./config.js");
const db = await import("./db.js");
const queue = await import("./queue.js");
const { scanFolder } = await import("./scanner.js");
const { default: express } = await import("express");
const { registerSettingsTasksRoutes } = await import("./routes/settings-tasks.js");
const raw = db.default;

(globalThis as any).AI_SDK_LOG_WARNINGS = false;
config.setSetting("llm_mode", "single");
config.setSetting(
  "llm_connections",
  JSON.stringify([{ id: "a", label: "A", provider: "local", model: "test", endpoint: "http://a.test/v1" }]),
);
const localFetch = globalThis.fetch;
globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("http://a.test/")) return localFetch(input, init);
  if (url.endsWith("/models")) return new Response('{"data":[]}', { status: 200 });
  if (!url.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
  const body = JSON.parse(String(init?.body ?? "{}"));
  const system = String(body.messages?.find((m: { role: string }) => m.role === "system")?.content ?? "");
  const content = system.includes("analyst") ? "{}" : JSON.stringify(["bonjour"]);
  return new Response(
    JSON.stringify({
      id: "x",
      object: "chat.completion",
      created: 0,
      model: "test",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}) as typeof fetch);

const app = express();
app.use(express.json());
registerSettingsTasksRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  queue.requestStop();
  server.closeAllConnections();
  server.close();
});

const SOURCE = "1\n00:00:01,000 --> 00:00:02,000\nhello\n";
const JAPANESE = "1\n00:00:01,000 --> 00:00:02,000\nこんにちは\n";

function japaneseTask(restored: boolean): number {
  const { lastInsertRowid } = raw
    .prepare(
      "INSERT INTO tasks (source_lang, target_lang, output_pattern, lang_code, enabled, restored, created_at) VALUES ('Automatic', ?, '{{name}}.{{lang_code}}.srt', 'jpn', 0, ?, '2026-01-01T00:00:00.000Z')",
    )
    .run(restored ? "Restored task" : "Japanese", restored ? 1 : 0);
  return Number(lastInsertRowid);
}

/** A folder where Show1 is translated to Japanese and Show2 waits as an error, both named .jpn.srt. */
function japaneseShows(name: string, taskId: number): { dir: string; done: number; waiting: number } {
  const dir = path.join(mediaDir, name);
  fs.mkdirSync(dir);
  for (const show of ["Show1", "Show2"]) fs.writeFileSync(path.join(dir, `${show}.srt`), SOURCE);
  fs.writeFileSync(path.join(dir, "Show1.jpn.srt"), JAPANESE);
  const insert = raw.prepare(
    "INSERT INTO jobs (task_id, srt_path, output_path, status, output_claim) VALUES (?, ?, ?, ?, ?)",
  );
  const job = (show: string, status: string, claimed: boolean) => {
    const output = path.join(dir, `${show}.jpn.srt`);
    return Number(
      insert.run(taskId, path.join(dir, `${show}.srt`), output, status, claimed ? output.toLowerCase() : null)
        .lastInsertRowid,
    );
  };
  return { dir, done: job("Show1", "done", true), waiting: job("Show2", "error", true) };
}

const moveTask = (id: number, target_lang: string, lang_code: string) =>
  fetch(`${url}/api/tasks/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ target_lang, lang_code, enabled: 1 }),
  });

const filesIn = (dir: string) =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      // Every translation also keeps its title in this hidden file; the tests here are about the subtitles.
      .filter((name) => name !== ".subsmelt_titles.json")
      .map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]),
  );

test("a restored task given French, then retried and forced, never writes French into a .jpn.srt", async () => {
  const id = japaneseTask(true);
  const { dir, done, waiting } = japaneseShows("restored", id);

  assert.equal((await moveTask(id, "French", "fra")).status, 200);
  db.resetJobs([waiting]);
  db.forceJob(done);
  await queue.processQueue();

  const files = filesIn(dir);
  assert.equal(files["Show1.jpn.srt"], JAPANESE, "the Japanese translation keeps its bytes");
  assert.equal(files["Show2.jpn.srt"], undefined, "no .jpn.srt is written for French");
  assert.match(files["Show2.fra.srt"] ?? "", /bonjour/);
  const outputs = (raw.prepare("SELECT output_path FROM jobs WHERE task_id = ?").pluck().all(id) as string[]).map(
    (output) => path.basename(output),
  );
  assert.deepEqual(outputs, ["Show2.fra.srt"], "no job of the task names a Japanese file");
});

test("the Library shows a task moved to German as not translated, and leaves the Japanese file alone", async () => {
  const id = japaneseTask(false);
  const { dir } = japaneseShows("library", id);
  fs.writeFileSync(path.join(dir, "Show1.mkv"), "");

  assert.equal((await moveTask(id, "German", "deu")).status, 200);
  const { files } = await scanFolder(true);

  const show1 = files
    .find((file) => file.videoPath === path.join(dir, "Show1.mkv"))
    ?.subtitles.find((subtitle) => subtitle.srtName === "Show1.srt");
  const german = show1?.tasks.find((task) => task.taskId === id);
  assert.equal(german?.outputName, "Show1.deu.srt");
  assert.equal(german?.outputExists, false);
  assert.notEqual(german?.status, "done");
  assert.equal(fs.readFileSync(path.join(dir, "Show1.jpn.srt"), "utf8"), JAPANESE);
});

test("a task's language cannot change while one of its jobs is translating", async () => {
  const id = japaneseTask(false);
  const { waiting } = japaneseShows("running", id);
  raw.prepare("UPDATE jobs SET status = 'translating' WHERE id = ?").run(waiting);

  const res = await moveTask(id, "Italian", "ita");
  const body = (await res.json()) as { error?: string };

  assert.equal(res.status, 409);
  assert.match(String(body.error), /translating/);
  assert.equal(config.getTask(id)?.target_lang, "Japanese");
  assert.equal(raw.prepare("SELECT COUNT(*) FROM jobs WHERE task_id = ?").pluck().get(id), 2);
});

test("a task whose language stays keeps its finished jobs", async () => {
  const id = japaneseTask(false);
  const { done } = japaneseShows("same-language", id);

  const res = await fetch(`${url}/api/tasks/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt_override: "Polite form.", enabled: 1 }),
  });

  assert.equal(res.status, 200);
  assert.equal(db.getJob(done)?.status, "done");
  assert.equal(path.basename(db.getJob(done)!.output_path), "Show1.jpn.srt");
});

test("a task whose pattern writes into a subfolder moves its waiting jobs to that same subfolder", async () => {
  const { lastInsertRowid } = raw
    .prepare(
      "INSERT INTO tasks (source_lang, target_lang, output_pattern, lang_code, enabled, restored, created_at) VALUES ('Automatic', 'Japanese', 'subs/{{name}}.{{lang_code}}.srt', 'jpn', 0, 0, '2026-01-01T00:00:00.000Z')",
    )
    .run();
  const id = Number(lastInsertRowid);
  const dir = path.join(mediaDir, "subfolder");
  fs.mkdirSync(path.join(dir, "subs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "Show.srt"), SOURCE);
  raw
    .prepare("INSERT INTO jobs (task_id, srt_path, output_path, status) VALUES (?, ?, ?, 'error')")
    .run(id, path.join(dir, "Show.srt"), path.join(dir, "subs/Show.jpn.srt"));

  assert.equal((await moveTask(id, "Italian", "ita")).status, 200);
  const outputs = raw.prepare("SELECT output_path FROM jobs WHERE task_id = ?").pluck().all(id);
  assert.deepEqual(outputs, [path.join(dir, "subs/Show.ita.srt")]);
});

const HAND_MADE = "1\n00:00:01,000 --> 00:00:02,000\na subtitle made by hand\n";

/** A folder with Show.srt translated to Japanese by `taskId`, and its job re-translated (forced) and waiting. */
function forcedJapaneseShow(name: string, taskId: number, source = "Show.srt"): { dir: string; job: number } {
  const dir = path.join(mediaDir, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, source), SOURCE);
  fs.writeFileSync(path.join(dir, "Show.jpn.srt"), JAPANESE);
  const output = path.join(dir, "Show.jpn.srt");
  const job = Number(
    raw
      .prepare("INSERT INTO jobs (task_id, srt_path, output_path, status, output_claim) VALUES (?, ?, ?, 'done', ?)")
      .run(taskId, path.join(dir, source), output, output.toLowerCase()).lastInsertRowid,
  );
  assert.equal(db.forceJob(job), 1);
  return { dir, job };
}

test("a waiting re-translate moved to Spanish leaves the Spanish file already there alone", async () => {
  const id = japaneseTask(false);
  const { dir } = forcedJapaneseShow("forced-hand-made", id);
  fs.writeFileSync(path.join(dir, "Show.spa.srt"), HAND_MADE);

  assert.equal((await moveTask(id, "Spanish", "spa")).status, 200);
  await queue.processQueue();

  assert.deepEqual(filesIn(dir), { "Show.srt": SOURCE, "Show.jpn.srt": JAPANESE, "Show.spa.srt": HAND_MADE });
});

test("a re-translate that failed, moved to Portuguese and retried, leaves the Portuguese file already there alone", async () => {
  const id = japaneseTask(false);
  const { dir, job } = forcedJapaneseShow("forced-failed", id);
  raw.prepare("UPDATE jobs SET status = 'error', error = 'The LLM did not answer' WHERE id = ?").run(job);
  fs.writeFileSync(path.join(dir, "Show.por.srt"), HAND_MADE);

  assert.equal((await moveTask(id, "Portuguese", "por")).status, 200);
  assert.deepEqual(db.resetJobs([job]), [job]);
  await queue.processQueue();

  assert.deepEqual(filesIn(dir), { "Show.srt": SOURCE, "Show.jpn.srt": JAPANESE, "Show.por.srt": HAND_MADE });
});

test("a waiting re-translate moved to its own source's language never writes over the source", async () => {
  const id = japaneseTask(false);
  const { dir, job } = forcedJapaneseShow("forced-into-source", id, "Show.nld.srt");

  assert.equal((await moveTask(id, "Dutch", "nld")).status, 200);
  await queue.processQueue();

  assert.deepEqual(filesIn(dir), { "Show.nld.srt": SOURCE, "Show.jpn.srt": JAPANESE });
  assert.equal(db.getJob(job)?.status, "error");
  assert.match(String(db.getJob(job)?.error), /source/);
  db.forceJob(job);
  await queue.processQueue();
  assert.equal(
    fs.readFileSync(path.join(dir, "Show.nld.srt"), "utf8"),
    SOURCE,
    "re-translating it again is refused too",
  );
});

test("a job whose output is its own source never runs, even forced", async () => {
  const id = japaneseTask(false);
  const dir = path.join(mediaDir, "output-is-source");
  fs.mkdirSync(dir);
  const source = path.join(dir, "Show.srt");
  fs.writeFileSync(source, SOURCE);
  const job = Number(
    raw
      .prepare("INSERT INTO jobs (task_id, srt_path, output_path, status, force) VALUES (?, ?, ?, 'pending', 1)")
      .run(id, source, path.join(dir, "show.SRT")).lastInsertRowid,
  );

  await queue.processQueue();

  assert.deepEqual(filesIn(dir), { "Show.srt": SOURCE });
  assert.equal(db.getJob(job)?.status, "error");
  assert.match(String(db.getJob(job)?.error), /source/);
});

test("editing or deleting a task that is gone answers 404", async () => {
  const id = japaneseTask(false);
  raw.prepare("DELETE FROM tasks WHERE id = ?").run(id);

  const edit = await moveTask(id, "Korean", "kor");
  const deletion = await fetch(`${url}/api/tasks/${id}`, { method: "DELETE" });

  assert.equal(edit.status, 404);
  assert.equal(deletion.status, 404);
  assert.equal(config.getTask(id), undefined);
});
