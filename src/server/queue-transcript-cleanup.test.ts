import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  addJob,
  CHUNK,
  chatCompletion,
  config,
  db,
  mediaDir,
  moduleFetch,
  queue,
  splitSrt,
  srtCueTexts,
  useConnections,
  waitFor,
} from "./queue-split-harness.js";
import { streamable } from "./translator/streaming-chat-fixture.js";
import { correctionOriginalPath } from "./corrections.js";
import { markTranscribed } from "./transcript-marks.js";
import { parseTranscriptCleanup } from "../shared/transcript-cleanup.js";

type Edit = { index: number; text: string };

interface Llm {
  cleanups: Edit[][];
  translated: string[];
  answer: (lines: Edit[]) => Edit[] | string;
  hold?: Promise<void>;
  stallOn?: string;
  down?: boolean;
}

const unreachable = () =>
  new TypeError("fetch failed", { cause: Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }) });

function stall(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), {
      once: true,
    });
  });
}

function useLlm(t: TestContext, answer: Llm["answer"]): Llm {
  const llm: Llm = { cleanups: [], translated: [], answer };
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    if (llm.down) throw unreachable();
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/models")) return new Response('{"data":[]}', { status: 200 });
    const body = JSON.parse(String(init?.body ?? "{}"));
    const system = String(body.messages?.find((m: { role: string }) => m.role === "system")?.content ?? "");
    const user = String(body.messages?.find((m: { role: string }) => m.role === "user")?.content ?? "");
    if (system.includes("speech-recognition errors")) {
      const { lines } = JSON.parse(user.slice(user.indexOf("{\n"))) as { lines: Edit[] };
      llm.cleanups.push(lines);
      await llm.hold;
      const reply = llm.answer(lines);
      return chatCompletion(typeof reply === "string" ? reply : JSON.stringify({ edits: reply }));
    }
    if (system.includes("subtitle content analyst")) return chatCompletion("Summary.");
    const lines = JSON.parse(user.slice(user.lastIndexOf("["))) as string[];
    llm.translated.push(...lines);
    if (llm.stallOn && lines.includes(llm.stallOn)) return stall(init);
    return chatCompletion(JSON.stringify(lines.map((line) => `Z-${line}`)));
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = moduleFetch;
  });
  return llm;
}

const fixCue2: Llm["answer"] = (lines) =>
  lines.filter((line) => line.text === "cue 2").map(({ index }) => ({ index, text: "Cue 2." }));

function useJob(t: TestContext, { transcribed = true } = {}) {
  config.setSetting("transcript_cleanup", "1");
  useConnections("single", [
    { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
  ]);
  const job = addJob({ srtExists: false, outputExists: false });
  const srtPath = db.getJob(job)!.srt_path;
  const uniqueLine = `cue 3 of job ${job}`;
  const transcript = splitSrt(3).replace("cue 3", uniqueLine);
  fs.writeFileSync(srtPath, transcript, "utf8");
  if (transcribed) markTranscribed(srtPath);
  t.after(() => {
    config.setSetting("transcript_cleanup", "0");
    CHUNK.size = 20;
    db.deleteJob(job);
  });
  return {
    job,
    srtPath,
    uniqueLine,
    transcript,
    cleaned: transcript.replace("cue 2", "Cue 2."),
    translation: ["Z-cue 1", "Z-Cue 2.", `Z-${uniqueLine}`],
  };
}

const source = (srtPath: string) => fs.readFileSync(srtPath, "utf8");
const outputCues = (job: number) => srtCueTexts(fs.readFileSync(db.getJob(job)!.output_path, "utf8"));
const outcome = (job: number) => parseTranscriptCleanup(db.getJob(job)?.transcript_cleanup);
const usageKinds = (job: number) =>
  (db.default.prepare("SELECT kind FROM llm_usage WHERE job_id = ?").all(job) as { kind: string }[]).map((r) => r.kind);

test("a transcript SubSmelt wrote is cleaned in the fixed lines only, kept as it was, and translated as cleaned", async (t) => {
  const llm = useLlm(t, fixCue2);
  const { job, srtPath, transcript, cleaned, translation } = useJob(t);

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), cleaned, "only the fixed line changed; numbers and timings are byte for byte the same");
  assert.equal(fs.readFileSync(correctionOriginalPath(srtPath), "utf8"), transcript);
  assert.deepEqual(outputCues(job), translation);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1, failedBatches: 0 });
  assert.equal(llm.cleanups.length, 1);
  assert.ok(usageKinds(job).includes("cleanup"));
});

test("a cleaned transcript is not cleaned again when the job runs again", async (t) => {
  const llm = useLlm(t, fixCue2);
  const { job, srtPath, cleaned } = useJob(t);
  await queue.processQueue();
  llm.answer = () => [{ index: 1, text: "Cue 1." }];

  assert.equal(queue.forceJobFromScratch(job), 1);
  await queue.processQueue();

  assert.equal(llm.cleanups.length, 1);
  assert.equal(source(srtPath), cleaned);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1, failedBatches: 0 });
});

test("a subtitle SubSmelt did not transcribe is never sent for cleanup or rewritten", async (t) => {
  const llm = useLlm(t, fixCue2);
  const { job, srtPath, transcript } = useJob(t, { transcribed: false });

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.deepEqual(llm.cleanups, []);
  assert.equal(source(srtPath), transcript);
  assert.equal(fs.existsSync(correctionOriginalPath(srtPath)), false);
  assert.deepEqual(outcome(job), { status: "skipped", reason: "not_transcript" });
});

test("a reply that is not an edit list keeps the transcript as Whisper wrote it", async (t) => {
  useLlm(t, () => "I fixed a few lines for you.");
  const { job, srtPath, transcript } = useJob(t);

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), transcript);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 0, failedBatches: 1 });
});

test("an edit that rewrites a line is refused and the line stays as transcribed", async (t) => {
  useLlm(t, () => [
    { index: 1, text: "Hola, esto es una traducción" },
    { index: 2, text: "Cue 2." },
  ]);
  const { job, srtPath, cleaned } = useJob(t);

  await queue.processQueue();

  assert.equal(source(srtPath), cleaned);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1, failedBatches: 0 });
});

test("two tasks on one transcript clean it once and both translate the cleaned text", async (t) => {
  const llm = useLlm(t, fixCue2);
  let release = () => {};
  llm.hold = new Promise((resolve) => {
    release = resolve;
  });
  const { job, srtPath, cleaned, translation } = useJob(t);
  useConnections("parallel", [
    { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
    { id: "b", label: "Anchor", provider: "local", model: "m", endpoint: "http://anchor.test/v1", order: 1 },
  ]);
  const german = Number(
    config.createTask({
      source_lang: "Automatic",
      target_lang: "German",
      output_pattern: "{{name}}.{{lang_code}}.srt",
      lang_code: "deu",
    }).lastInsertRowid,
  );
  const second = Number(
    db.createJob({
      task_id: german,
      srt_path: srtPath,
      output_path: path.join(mediaDir, `${path.basename(srtPath, ".srt")}.deu.srt`),
      video_path: null,
    }).lastInsertRowid,
  );
  t.after(() => {
    db.deleteJob(second);
    config.deleteTask(german);
  });

  const run = queue.processQueue();
  await waitFor(
    () => llm.cleanups.length === 1 && [job, second].every((id) => db.getJob(id)?.status === "translating"),
    "both jobs started, one cleaning",
  );
  release();
  await run;

  assert.equal(llm.cleanups.length, 1);
  assert.equal(source(srtPath), cleaned);
  for (const id of [job, second]) assert.deepEqual(outputCues(id), translation);
  assert.deepEqual(
    [outcome(job), outcome(second)].map((o) => (o?.status === "skipped" ? o.reason : o?.status)).sort(),
    ["already_cleaned", "cleaned"],
  );
});

test("a transcript replaced while the LLM reads it is kept as replaced and translated as it now is", async (t) => {
  const llm = useLlm(t, fixCue2);
  let release = () => {};
  llm.hold = new Promise((resolve) => {
    release = resolve;
  });
  const { job, srtPath } = useJob(t);
  const replaced = splitSrt(3).replace("cue 1", `new transcript of job ${job}`);

  const run = queue.processQueue();
  await waitFor(() => llm.cleanups.length === 1, "the cleanup request");
  fs.writeFileSync(srtPath, replaced, "utf8");
  release();
  await run;

  assert.equal(source(srtPath), replaced);
  assert.deepEqual(outcome(job), { status: "skipped", reason: "not_saved" });
  assert.equal(outputCues(job)[0], `Z-new transcript of job ${job}`);
});

test("a job stopped mid-translation continues from its saved chunks without cleaning again", async (t) => {
  const llm = useLlm(t, fixCue2);
  const { job, srtPath, uniqueLine, cleaned, translation } = useJob(t);
  CHUNK.size = 1;
  llm.stallOn = uniqueLine;

  const run = queue.processQueue();
  await waitFor(() => llm.translated.includes(uniqueLine), "the stalled chunk");
  queue.requestStop();
  await run;
  assert.equal(db.getJob(job)?.status, "pending");
  llm.stallOn = undefined;
  llm.translated.length = 0;
  llm.answer = () => [{ index: 1, text: "Cue 1." }];

  await queue.processQueue();

  assert.equal(llm.cleanups.length, 1);
  assert.deepEqual(llm.translated, [uniqueLine], "the chunks saved before the stop are kept");
  assert.equal(source(srtPath), cleaned);
  assert.deepEqual(outputCues(job), translation);
});

const TICK_MS = 1_000;
const MINUTE_MS = 60_000;

async function advance(t: TestContext, ms: number, done: () => boolean) {
  for (let elapsed = 0; elapsed < ms && !done(); elapsed += TICK_MS) {
    t.mock.timers.tick(TICK_MS);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("with every connection down, the job waits with its transcript untouched, then cleans and translates it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const llm = useLlm(t, fixCue2);
  llm.down = true;
  const { job, srtPath, transcript, cleaned, translation } = useJob(t);
  t.after(() => queue.requestStop());

  const run = queue.processQueue();
  let settled = false;
  void run.finally(() => {
    settled = true;
  });
  await advance(t, 5 * MINUTE_MS, () => settled);

  assert.equal(db.getJob(job)?.status, "pending", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), transcript);
  assert.equal(outcome(job), null);

  llm.down = false;
  await advance(t, 15 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), cleaned);
  assert.deepEqual(outputCues(job), translation);
});
