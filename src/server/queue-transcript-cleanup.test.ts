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
  taskId,
  useConnections,
  waitFor,
} from "./queue-split-harness.js";
import { streamable } from "./translator/streaming-chat-fixture.js";
import { correctionOriginalPath } from "./corrections.js";
import { markTranscribed } from "./transcript-marks.js";
import { withSourceLock } from "./queue/transcript-cleanup.js";
import { CLEANUP_RETRIES } from "./translator/transcript-cleanup.js";
import { parseTranscriptCleanup } from "../shared/transcript-cleanup.js";
import { emptyFolderSettings, type TriState } from "../shared/folder-settings.js";

const { removeFolderSettings, saveFolderSettings } = await import("./folder-settings.js");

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

let transcripts = 0;
function jobIn(folder: string): number {
  fs.mkdirSync(path.join(mediaDir, folder), { recursive: true });
  const name = path.join(mediaDir, folder, `transcript-${++transcripts}`);
  const created = db.createJob({
    task_id: taskId,
    srt_path: `${name}.srt`,
    output_path: `${name}.spa.srt`,
    video_path: null,
  });
  return Number(created.lastInsertRowid);
}

function useJob(t: TestContext, { transcribed = true, folder = "" } = {}) {
  config.setSetting("transcript_cleanup", "1");
  useConnections("single", [
    { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
  ]);
  const job = folder ? jobIn(folder) : addJob({ srtExists: false, outputExists: false });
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
const logMessages = (job: number) =>
  (db.default.prepare("SELECT message FROM logs WHERE job_id = ?").all(job) as { message: string }[]).map(
    (r) => r.message,
  );

test("a transcript SubSmelt wrote is cleaned in the fixed lines only, kept as it was, and translated as cleaned", async (t) => {
  const llm = useLlm(t, fixCue2);
  const { job, srtPath, transcript, cleaned, translation } = useJob(t);

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), cleaned, "only the fixed line changed; numbers and timings are byte for byte the same");
  assert.equal(fs.readFileSync(correctionOriginalPath(srtPath), "utf8"), transcript);
  assert.deepEqual(outputCues(job), translation);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1 });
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
  assert.deepEqual(outcome(job), { status: "skipped", reason: "already_cleaned" });
});

test("a job run again with the cleanup off shows no cleanup result", async (t) => {
  useLlm(t, fixCue2);
  const { job } = useJob(t);
  await queue.processQueue();
  config.setSetting("transcript_cleanup", "0");

  assert.equal(queue.forceJobFromScratch(job), 1);
  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(outcome(job), null);
});

async function useFolderCleanup(t: TestContext, folder: string, transcriptCleanup: TriState) {
  await saveFolderSettings({ ...emptyFolderSettings(folder), transcriptCleanup }, mediaDir);
  t.after(() => removeFolderSettings(folder));
}

test("the folder of a transcript decides its cleanup over the global setting, down to its subfolders", async (t) => {
  const llm = useLlm(t, fixCue2);
  await useFolderCleanup(t, "YouTube", "off");
  await useFolderCleanup(t, "Movies", "on");
  const talk = useJob(t, { folder: "YouTube/Talks" });

  await queue.processQueue();

  assert.equal(db.getJob(talk.job)?.status, "done", db.getJob(talk.job)?.error ?? "");
  assert.deepEqual(llm.cleanups, [], "off in YouTube while the global setting is on");
  assert.equal(source(talk.srtPath), talk.transcript);
  assert.equal(outcome(talk.job), null);

  const movie = useJob(t, { folder: "Movies" });
  config.setSetting("transcript_cleanup", "0");
  await queue.processQueue();

  assert.equal(source(movie.srtPath), movie.cleaned, "on in Movies while the global setting is off");
  assert.deepEqual(outcome(movie.job), { status: "cleaned", lines: 1 });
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

test("a batch answered with prose is asked again and cleaned, and both requests count as cleanup usage", async (t) => {
  let replies = 0;
  const llm = useLlm(t, (lines) => (++replies === 1 ? "I fixed a few lines for you." : fixCue2(lines)));
  const { job, srtPath, cleaned, translation } = useJob(t);

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), cleaned);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1 });
  assert.deepEqual(outputCues(job), translation);
  assert.equal(llm.cleanups.length, 2);
  assert.equal(usageKinds(job).filter((kind) => kind === "cleanup").length, 2);
});

test("a server that answers the same request the same way gets a different request the next time, and its answer cleans the transcript", async (t) => {
  useLlm(t, fixCue2);
  const answering = globalThis.fetch;
  const bodies: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    if (!body.includes("speech-recognition errors")) return answering(input, init);
    bodies.push(body);
    return body === bodies[0] ? chatCompletion("I fixed a few lines for you.") : answering(input, init);
  }) as typeof fetch;
  const { job, srtPath, cleaned, translation } = useJob(t);

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(bodies.length, 2);
  assert.equal(source(srtPath), cleaned);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1 });
  assert.deepEqual(outputCues(job), translation);
});

test("a reply that is never an edit list keeps the transcript as Whisper wrote it after the retries", async (t) => {
  const llm = useLlm(t, () => "I fixed a few lines for you.");
  const { job, srtPath, transcript } = useJob(t);

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), transcript);
  assert.equal(fs.existsSync(correctionOriginalPath(srtPath)), false);
  assert.deepEqual(outcome(job), { status: "skipped", reason: "no_answer" });
  assert.equal(llm.cleanups.length, 1 + CLEANUP_RETRIES);
});

test("a job cancelled while its cleanup asks again stops, with its transcript untouched", async (t) => {
  useLlm(t, () => "I fixed a few lines for you.");
  const answering = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(init?.body ?? "").includes("speech-recognition errors") && ++requests === 2) return stall(init);
    return answering(input, init);
  }) as typeof fetch;
  const { job, srtPath, transcript } = useJob(t);

  const run = queue.processQueue();
  await waitFor(() => requests === 2, "the cleanup asked again");
  assert.equal(queue.requestJobCancel(job), true);
  await run;

  assert.equal(db.getJob(job)?.error, "Cancelled by user");
  assert.equal(requests, 2);
  assert.equal(source(srtPath), transcript);
  assert.equal(outcome(job), null);
});

test("when every cleanup request fails, the transcript stays as transcribed and the next run cleans it", async (t) => {
  const llm = useLlm(t, fixCue2);
  const answering = globalThis.fetch;
  let failing = true;
  let failed = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (failing && String(init?.body ?? "").includes("speech-recognition errors")) {
      failed++;
      return new Response('{"error":{"message":"overloaded"}}', { status: 500 });
    }
    return answering(input, init);
  }) as typeof fetch;
  const { job, srtPath, transcript, cleaned, translation } = useJob(t);

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), transcript);
  assert.deepEqual(outcome(job), { status: "skipped", reason: "no_answer" });
  assert.equal(failed, 2, "the SDK sends the request again once, and the cleanup does not ask again");

  failing = false;
  assert.equal(queue.forceJobFromScratch(job), 1);
  await queue.processQueue();

  assert.equal(llm.cleanups.length, 1);
  assert.equal(source(srtPath), cleaned);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1 });
  assert.deepEqual(outputCues(job), translation);
});

test("a cleanup request that times out is not sent again: the transcript is translated as transcribed and the connection stays in use", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  useLlm(t, fixCue2);
  const answering = globalThis.fetch;
  let cleanups = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(init?.body ?? "").includes("speech-recognition errors")) return answering(input, init);
    cleanups++;
    return stall(init);
  }) as typeof fetch;
  const timeout = config.getSetting("request_timeout_s");
  config.setSetting("request_timeout_s", "10");
  t.after(() => config.setSetting("request_timeout_s", timeout));
  const { job, srtPath, transcript, uniqueLine } = useJob(t);

  const run = queue.processQueue();
  let settled = false;
  void run.finally(() => {
    settled = true;
  });
  await advance(t, 5 * MINUTE_MS, () => settled);

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(cleanups, 1);
  assert.deepEqual(outcome(job), { status: "skipped", reason: "no_answer" });
  assert.equal(source(srtPath), transcript);
  assert.deepEqual(outputCues(job), ["Z-cue 1", "Z-cue 2", `Z-${uniqueLine}`]);
  assert.deepEqual(
    logMessages(job).filter((message) => message.includes("dropped")),
    [],
  );
});

test("a transcript Whisper writes again with the same words is cleaned again, once", async (t) => {
  const llm = useLlm(t, fixCue2);
  const { job, srtPath, transcript, cleaned } = useJob(t);
  await queue.processQueue();
  fs.writeFileSync(srtPath, transcript, "utf8");
  markTranscribed(srtPath);

  for (let run = 0; run < 2; run++) {
    assert.equal(queue.forceJobFromScratch(job), 1);
    await queue.processQueue();
  }

  assert.equal(llm.cleanups.length, 2, "once for each time Whisper wrote it");
  assert.equal(source(srtPath), cleaned);
});

test("a cleaned transcript renamed into place just before the process dies is not cleaned again", async (t) => {
  const llm = useLlm(t, fixCue2);
  const { job, srtPath, cleaned } = useJob(t);
  const rename = fs.renameSync;
  const dies = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (String(from).endsWith(".corrections.tmp")) throw new Error("the process died right after the rename");
  });
  await queue.processQueue();
  dies.mock.restore();
  assert.equal(source(srtPath), cleaned);

  assert.equal(queue.forceJobFromScratch(job), 1);
  await queue.processQueue();

  assert.equal(llm.cleanups.length, 1);
  assert.equal(source(srtPath), cleaned);
});

test("an edit that rewrites a line is refused and the line stays as transcribed", async (t) => {
  useLlm(t, () => [
    { index: 1, text: "Hola, esto es una traducción" },
    { index: 2, text: "Cue 2." },
  ]);
  const { job, srtPath, cleaned } = useJob(t);

  await queue.processQueue();

  assert.equal(source(srtPath), cleaned);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1 });
});

const ASS_HEAD =
  "[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Default,Arial\n\n[Events]\n" +
  "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n";

test("an ASS edit that moves a line break or leaves a line empty is refused, and the other lines are still cleaned", async (t) => {
  useLlm(t, () => [
    { index: 1, text: "\\N{\\an8}line aline b" },
    { index: 2, text: "{\\fnNoto Sans}okay\\N   " },
    { index: 3, text: "Cue 3." },
  ]);
  config.setSetting("transcript_cleanup", "1");
  useConnections("single", [
    { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
  ]);
  const srtPath = path.join(mediaDir, "ass-cleanup.ass");
  const dialogue = (text: string, second: number) =>
    `Dialogue: 0,0:00:0${second}.00,0:00:0${second}.50,Default,,0,0,0,,${text}\n`;
  const lines = ["{\\an8}line a\\Nline b", "{\\fnNoto Sans}okay\\Nyes then", "cue 3"];
  const transcript = ASS_HEAD + lines.map((text, i) => dialogue(text, i + 1)).join("");
  fs.writeFileSync(srtPath, transcript, "utf8");
  markTranscribed(srtPath);
  const output = path.join(mediaDir, "ass-cleanup.spa.ass");
  const job = Number(
    db.createJob({ task_id: taskId, srt_path: srtPath, output_path: output, video_path: null }).lastInsertRowid,
  );
  t.after(() => {
    config.setSetting("transcript_cleanup", "0");
    db.deleteJob(job);
  });

  await queue.processQueue();

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), transcript.replace("cue 3", "Cue 3."));
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1 });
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

function holdSourceLock(t: TestContext, srtPath: string) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = withSourceLock(srtPath, () => held, new AbortController().signal);
  t.after(() => release());
  return { release, done };
}

test("a job waiting for another job to prepare its transcript can be cancelled while it waits", async (t) => {
  const llm = useLlm(t, fixCue2);
  const { job, srtPath, transcript } = useJob(t);
  const other = holdSourceLock(t, srtPath);

  const run = queue.processQueue();
  await waitFor(() => db.getJob(job)?.status === "translating", "the job started");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(queue.requestJobCancel(job), true);
  await waitFor(() => db.getJob(job)?.status === "error", "the cancelled job ended", 2_000);
  other.release();
  await run;

  assert.equal(db.getJob(job)?.error, "Cancelled by user");
  assert.deepEqual(llm.cleanups, []);
  assert.equal(source(srtPath), transcript);
});

test("a cancelled wait for a transcript does not let the next job in while the file is still being prepared", {
  timeout: 5_000,
}, async (t) => {
  const srtPath = path.join(mediaDir, "Lock.srt");
  const first = holdSourceLock(t, srtPath);
  const cancel = new AbortController();
  const cancelled = withSourceLock(srtPath, async () => "ran", cancel.signal);
  let thirdRan = false;
  const third = withSourceLock(
    srtPath,
    async () => {
      thirdRan = true;
    },
    new AbortController().signal,
  );

  cancel.abort(new Error("JOB_CANCELLED"));
  await assert.rejects(cancelled, /JOB_CANCELLED/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(thirdRan, false);
  first.release();
  await Promise.all([first.done, third]);
  assert.equal(thirdRan, true);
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

test("when every connection goes down before a batch is asked again, the job waits instead of giving up, then cleans", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let replies = 0;
  const llm = useLlm(t, (lines) => {
    if (++replies > 1) return fixCue2(lines);
    llm.down = true;
    return "I fixed a few lines for you.";
  });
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
  assert.equal(outcome(job), null, "the retry waits for a connection, as a translation does, instead of giving up");

  llm.down = false;
  await advance(t, 15 * MINUTE_MS, () => db.getJob(job)?.status === "done" && !queue.isQueueRunning());

  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  assert.equal(source(srtPath), cleaned);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1 });
  assert.deepEqual(outputCues(job), translation);
  assert.equal(llm.cleanups.length, 2);
});

test("a late cleanup failure leaves the source intact and the next job resumes accepted batches", async (t) => {
  const llm = useLlm(t, (lines) => (lines[0].index === 1 ? fixCue2(lines) : "not an edit list"));
  const { job, srtPath } = useJob(t);
  const transcript = splitSrt(53);
  fs.writeFileSync(srtPath, transcript);
  markTranscribed(srtPath);
  await queue.processQueue();
  assert.equal(source(srtPath), transcript);
  assert.deepEqual(outcome(job), { status: "skipped", reason: "no_answer" });
  llm.answer = () => [];
  llm.cleanups.length = 0;
  assert.equal(queue.forceJobFromScratch(job), 1);
  await queue.processQueue();
  assert.deepEqual(
    llm.cleanups.map((lines) => lines[0].index),
    [51],
  );
  assert.equal(source(srtPath), transcript.replace("cue 2\n", "Cue 2.\n"));
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 1 });
});

test("cleanup rejects a model-inserted display control and keeps safe edits", async (t) => {
  useLlm(t, () => [
    { index: 1, text: "cue \u202e1" },
    { index: 2, text: "Cue 2." },
  ]);
  const { srtPath, cleaned } = useJob(t);
  await queue.processQueue();
  assert.equal(source(srtPath), cleaned);
});

test("cleanup cannot fill a formatting-only cue or erase the last visible word", async (t) => {
  const llm = useLlm(t, () => [
    { index: 1, text: "<i>Hi</i>" },
    { index: 2, text: "<b></b>" },
  ]);
  const { job, srtPath, transcript } = useJob(t);
  const styled = transcript.replace("cue 1", "<i></i>").replace("cue 2", "<b>Go</b>");
  fs.writeFileSync(srtPath, styled);
  markTranscribed(srtPath);
  await queue.processQueue();
  assert.deepEqual(
    llm.cleanups[0].map(({ index }) => index),
    [2, 3],
  );
  assert.equal(source(srtPath), styled);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 0 });
});

test("changing the cleanup model discards a previous model's incomplete proposal", async (t) => {
  const llm = useLlm(t, (lines) => (lines[0].index === 1 ? fixCue2(lines) : "broken"));
  const { job, srtPath } = useJob(t);
  const transcript = splitSrt(52);
  fs.writeFileSync(srtPath, transcript);
  markTranscribed(srtPath);
  await queue.processQueue();
  assert.deepEqual(outcome(job), { status: "skipped", reason: "no_answer" });
  useConnections("single", [
    { id: "a", label: "Serenity", provider: "local", model: "new", endpoint: "http://serenity.test/v1", order: 0 },
  ]);
  llm.answer = () => [];
  llm.cleanups.length = 0;
  assert.equal(queue.forceJobFromScratch(job), 1);
  await queue.processQueue();
  assert.deepEqual(
    llm.cleanups.map((lines) => lines[0].index),
    [1, 51],
  );
  assert.equal(source(srtPath), transcript);
  assert.deepEqual(outcome(job), { status: "cleaned", lines: 0 });
});
