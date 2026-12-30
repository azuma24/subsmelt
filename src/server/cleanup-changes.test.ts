import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import express from "express";
import { fetch as callRoute } from "undici";
import { chatCompletion, config, db, mediaDir, moduleFetch, queue, splitSrt, taskId } from "./queue-split-harness.js";
import { streamable } from "./translator/streaming-chat-fixture.js";
import { correctionOriginalPath } from "./corrections.js";
import { markTranscribed } from "./transcript-marks.js";
import { parseTranscriptCleanup, type CleanupChanges } from "../shared/transcript-cleanup.js";

const { registerJobsRoutes } = await import("./routes/jobs.js");
const app = express();
app.use(express.json());
registerJobsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/jobs`;
after(() => {
  server.closeAllConnections();
  server.close();
});

type Edit = { index: number; text: string };

function useLlm(t: TestContext, answer: (lines: Edit[]) => Edit[]) {
  const llm = { cleanups: 0 };
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/models")) return new Response('{"data":[]}', { status: 200 });
    const body = JSON.parse(String(init?.body ?? "{}"));
    const system = String(body.messages?.find((m: { role: string }) => m.role === "system")?.content ?? "");
    const user = String(body.messages?.find((m: { role: string }) => m.role === "user")?.content ?? "");
    if (system.includes("speech-recognition errors")) {
      llm.cleanups++;
      const { lines } = JSON.parse(user.slice(user.indexOf("{\n"))) as { lines: Edit[] };
      return chatCompletion(JSON.stringify({ edits: answer(lines) }));
    }
    if (system.includes("subtitle content analyst")) return chatCompletion("Summary.");
    const lines = JSON.parse(user.slice(user.lastIndexOf("["))) as string[];
    return chatCompletion(JSON.stringify(lines.map((line) => `Z-${line}`)));
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = moduleFetch;
  });
  return llm;
}

const fix =
  (...fixes: [string, string][]) =>
  (lines: Edit[]) =>
    lines.flatMap(({ index, text }) => fixes.filter(([from]) => from === text).map(([, to]) => ({ index, text: to })));

let seq = 0;
function useTranscript(t: TestContext, transcript = splitSrt(3)) {
  config.setSetting("transcript_cleanup", "1");
  config.setSetting("llm_mode", "single");
  config.setSetting(
    "llm_connections",
    JSON.stringify([
      { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
    ]),
  );
  seq++;
  const srtPath = path.join(mediaDir, `restore-${seq}.srt`);
  fs.writeFileSync(srtPath, transcript, "utf8");
  markTranscribed(srtPath);
  const job = Number(
    db.createJob({
      task_id: taskId,
      srt_path: srtPath,
      output_path: path.join(mediaDir, `restore-${seq}.spa.srt`),
      video_path: null,
    }).lastInsertRowid,
  );
  t.after(() => {
    config.setSetting("transcript_cleanup", "0");
    config.setSetting("correction_rule_sets", "[]");
    db.deleteJob(job);
  });
  return { job, srtPath, transcript };
}

const source = (srtPath: string) => fs.readFileSync(srtPath, "utf8");
const changesOf = async (job: number) =>
  (await (await callRoute(`${base}/${job}/transcript-cleanup`)).json()) as CleanupChanges;

const revisionOf = (changes: CleanupChanges) => (changes.status === "cleaned" ? changes.revision : "");

/** Restores as the dialog does: with the revision of the list it shows, or of `listed` when the list is an older one. */
async function restore(job: number, lines: number[], listed?: CleanupChanges) {
  const revision = revisionOf(listed ?? (await changesOf(job)));
  const response = await callRoute(`${base}/${job}/transcript-cleanup/restore`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision, lines }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Settings for a Whisper backend that answers every upload with `transcript`, in English. */
async function useWhisper(t: TestContext, transcript: string): Promise<Record<string, string>> {
  const result = { type: "result", ok: true, content: transcript, language: "en", segments: 3 };
  const whisper = express();
  whisper.get("/health", (_req, res) => res.json({ ok: true }));
  whisper.post("/transcribe/upload/stream", (req, res) => {
    req.on("end", () => res.type("application/x-ndjson").end(`${JSON.stringify(result)}\n`));
    req.resume();
  });
  const backend = whisper.listen(0, "127.0.0.1");
  await once(backend, "listening");
  t.after(() => {
    backend.closeAllConnections();
    backend.close();
  });
  return {
    ...config.getAllSettings(),
    transcription_enabled: "1",
    transcription_backend_url: `http://127.0.0.1:${(backend.address() as AddressInfo).port}`,
    transcription_audio_only_upload: "0",
    transcription_model: "small",
    transcription_language: "auto",
  };
}

async function translate(job: number) {
  await queue.processQueue();
  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
}

test("the lines a cleanup changed are listed with their cue number, time, text before and after", async (t) => {
  useLlm(t, fix(["cue 2", "Cue 2."]));
  const { job } = useTranscript(t);
  await translate(job);

  const changes = await changesOf(job);

  assert.equal(changes.status, "cleaned");
  assert.deepEqual(changes.status === "cleaned" && changes.lines, [
    { index: 2, start: 1000, end: 1500, before: "cue 2", after: "Cue 2.", now: "Cue 2." },
  ]);
});

test("a cleanup that changed nothing lists no lines", async (t) => {
  useLlm(t, () => []);
  const { job } = useTranscript(t);
  await translate(job);

  const changes = await changesOf(job);

  assert.equal(changes.status, "cleaned");
  assert.deepEqual(changes.status === "cleaned" && changes.lines, []);
});

test("restore puts the cleaned lines back, and no later job cleans the transcript again", async (t) => {
  const llm = useLlm(t, fix(["cue 2", "Cue 2."], ["cue 3", "Cue 3."]));
  const { job, srtPath, transcript } = useTranscript(t);
  await translate(job);
  const translated = fs.readFileSync(db.getJob(job)!.output_path, "utf8");

  const restored = await restore(job, [2, 3]);

  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(restored.body, { ok: true, restored: 2, kept: 0 });
  assert.equal(source(srtPath), transcript, "byte for byte the transcript as it was before the cleanup");
  assert.equal(fs.readFileSync(db.getJob(job)!.output_path, "utf8"), translated, "the translation stays as it is");
  assert.equal((await changesOf(job)).status, "restored");

  assert.equal(queue.forceJobFromScratch(job), 1);
  await translate(job);

  assert.equal(llm.cleanups, 1);
  assert.equal(source(srtPath), transcript);
  assert.deepEqual(parseTranscriptCleanup(db.getJob(job)?.transcript_cleanup), {
    status: "skipped",
    reason: "restored",
  });
});

test("restore undoes the cleanup and keeps what the folder's Corrections rules wrote before it", async (t) => {
  useLlm(t, fix(["cue 2", "Cue 2."]));
  const rule = {
    id: "serenity",
    find: "serenity",
    replace: "Serenity",
    stage: "source",
    match: "word",
    caseSensitive: true,
    languages: [],
    enabled: true,
  };
  config.setSetting(
    "correction_rule_sets",
    JSON.stringify([{ id: "names", name: "Names", enabled: true, paths: [""], rules: [rule] }]),
  );
  const raw = splitSrt(3).replace("cue 1", "cue 1 serenity");
  const { job, srtPath } = useTranscript(t, raw);
  await translate(job);
  assert.match(source(srtPath), /cue 1 Serenity[\s\S]*Cue 2\./);

  assert.equal((await restore(job, [2])).status, 200);

  assert.equal(source(srtPath), raw.replace("serenity", "Serenity"));
  assert.equal(fs.readFileSync(correctionOriginalPath(srtPath), "utf8"), raw, "the first original is left as it was");
});

test("a line changed again after the cleanup is listed as it reads now, and restore keeps it", async (t) => {
  useLlm(t, fix(["cue 1", "Cue 1."], ["cue 2", "Cue 2."]));
  const { job, srtPath, transcript } = useTranscript(t);
  await translate(job);
  fs.writeFileSync(srtPath, source(srtPath).replace("Cue 1.", "Cue one, by hand."), "utf8");

  const changes = await changesOf(job);
  assert.deepEqual(changes.status === "cleaned" && changes.lines.map(({ index, now }) => [index, now]), [
    [1, "Cue one, by hand."],
    [2, "Cue 2."],
  ]);

  const restored = await restore(job, [2]);

  assert.deepEqual(restored.body, { ok: true, restored: 1, kept: 1 });
  assert.equal(source(srtPath), transcript.replace("cue 1", "Cue one, by hand."));

  assert.equal(queue.forceJobFromScratch(job), 1);
  await translate(job);
  assert.deepEqual(
    parseTranscriptCleanup(db.getJob(job)?.transcript_cleanup),
    { status: "skipped", reason: "not_transcript" },
    "a transcript edited by hand stays one SubSmelt no longer vouches for",
  );
});

test("restore keeps a Corrections rule applied after the cleanup, and later jobs say the transcript was restored", async (t) => {
  const llm = useLlm(t, fix(["cue 2", "Cue 2."]));
  const { job, srtPath, transcript } = useTranscript(t);
  await translate(job);
  const rule = {
    id: "three",
    find: "cue 3",
    replace: "cue three",
    stage: "source",
    match: "word",
    caseSensitive: true,
    languages: [],
    enabled: true,
  };
  config.setSetting(
    "correction_rule_sets",
    JSON.stringify([{ id: "numbers", name: "Numbers", enabled: true, paths: [""], rules: [rule] }]),
  );
  assert.equal(queue.forceJobFromScratch(job), 1);
  await translate(job);
  assert.equal(source(srtPath), transcript.replace("cue 2", "Cue 2.").replace("cue 3", "cue three"));

  assert.deepEqual((await restore(job, [2])).body, { ok: true, restored: 1, kept: 0 });
  assert.equal(source(srtPath), transcript.replace("cue 3", "cue three"));

  assert.equal(queue.forceJobFromScratch(job), 1);
  await translate(job);
  assert.equal(llm.cleanups, 1);
  assert.deepEqual(parseTranscriptCleanup(db.getJob(job)?.transcript_cleanup), {
    status: "skipped",
    reason: "restored",
  });
});

test("restore is refused while a job translates from the transcript, and the file stays cleaned", async (t) => {
  useLlm(t, fix(["cue 2", "Cue 2."]));
  const { job, srtPath } = useTranscript(t);
  await translate(job);
  const cleaned = source(srtPath);
  db.default.prepare("UPDATE jobs SET status = 'translating' WHERE id = ?").run(job);
  t.after(() => db.default.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(job));

  const refused = await restore(job, [2]);

  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "transcript_in_use");
  assert.equal(source(srtPath), cleaned);
});

test("restore is refused when the lines to put back are not the ones the confirm named", async (t) => {
  useLlm(t, fix(["cue 1", "Cue 1."], ["cue 2", "Cue 2."]));
  const { job, srtPath } = useTranscript(t);
  await translate(job);
  const cleaned = source(srtPath);

  const refused = await restore(job, [2]);

  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "cleanup_changed");
  assert.equal(source(srtPath), cleaned);
});

test("a transcript Whisper wrote again holds none of the cleanup's changes, and has nothing to restore", async (t) => {
  useLlm(t, fix(["cue 2", "Cue 2."]));
  const { job, srtPath, transcript } = useTranscript(t);
  await translate(job);
  const listed = await changesOf(job);
  const again = transcript.replace("cue 2", "Cue 2.");
  fs.writeFileSync(srtPath, again, "utf8");
  markTranscribed(srtPath);

  assert.deepEqual(await changesOf(job), { status: "retranscribed" });
  const refused = await restore(job, [2], listed);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "nothing_to_restore");
  assert.equal(source(srtPath), again);
});

test("a transcript that lost or gained cues since the cleanup is not matched to its lines", async (t) => {
  useLlm(t, fix(["cue 2", "Cue 2."]));
  const { job, srtPath } = useTranscript(t);
  await translate(job);
  fs.appendFileSync(srtPath, "\n4\n00:00:02,000 --> 00:00:02,500\ncue 4\n", "utf8");

  assert.deepEqual(await changesOf(job), { status: "cues_changed" });
});

test("a transcript never cleaned has no cleanup to list", async (t) => {
  useLlm(t, () => []);
  const { job } = useTranscript(t);
  config.setSetting("transcript_cleanup", "0");
  await translate(job);

  assert.deepEqual(await changesOf(job), { status: "unrecorded" });
});

test("a transcript Whisper wrote again and that was then edited by hand takes nothing from the earlier cleanup", async (t) => {
  useLlm(t, fix(["cue 2", "Cue 2."]));
  const video = path.join(mediaDir, "again.mkv");
  const srtPath = path.join(mediaDir, "again.eng.srt");
  fs.writeFileSync(video, "video");
  fs.writeFileSync(srtPath, splitSrt(3), "utf8");
  markTranscribed(srtPath);
  config.setSetting("transcript_cleanup", "1");
  const job = Number(
    db.createJob({
      task_id: taskId,
      srt_path: srtPath,
      output_path: path.join(mediaDir, "again.spa.srt"),
      video_path: video,
    }).lastInsertRowid,
  );
  t.after(() => {
    config.setSetting("transcript_cleanup", "0");
    db.deleteJob(job);
  });
  await translate(job);
  const listed = await changesOf(job);
  assert.equal(listed.status, "cleaned");

  // The new transcript happens to say in cue 2 what the old cleanup wrote there.
  const second = splitSrt(3).replace("cue 1", "another take").replace("cue 2", "Cue 2.");
  const { runTranscriptionAttempt } = await import("./transcription/runtime.js");
  const run = await runTranscriptionAttempt({
    videoPath: video,
    postAction: "transcribe_only",
    overwrite: true,
    settings: await useWhisper(t, second),
  });
  assert.equal(run.outputPath, srtPath);
  assert.deepEqual(await changesOf(job), { status: "retranscribed" });
  const edited = second.replace("cue 3", "cue 3, by hand");
  fs.writeFileSync(srtPath, edited, "utf8");

  assert.deepEqual(await changesOf(job), { status: "unrecorded" });
  const refused = await restore(job, [2], listed);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "nothing_to_restore");
  assert.equal(source(srtPath), edited, "no text of the earlier transcript is written into this one");
});

test("restore is refused when the transcript was cleaned again after the list was read", async (t) => {
  useLlm(t, fix(["cue 2", "Cue 2."], ["cue two", "Cue two."]));
  const { job, srtPath, transcript } = useTranscript(t);
  await translate(job);
  const listed = await changesOf(job);
  assert.deepEqual(listed.status === "cleaned" && listed.lines.map(({ index, before }) => [index, before]), [
    [2, "cue 2"],
  ]);

  fs.writeFileSync(srtPath, transcript.replace("cue 2", "cue two"), "utf8");
  markTranscribed(srtPath);
  assert.equal(queue.forceJobFromScratch(job), 1);
  await translate(job);
  const cleanedAgain = source(srtPath);
  assert.match(cleanedAgain, /Cue two\./);

  const refused = await restore(job, [2], listed);

  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "cleanup_changed");
  assert.equal(source(srtPath), cleanedAgain, "the confirm named other text, so nothing is written");
  const now = await changesOf(job);
  assert.notEqual(revisionOf(now), revisionOf(listed));
  assert.deepEqual((await restore(job, [2], now)).body, { ok: true, restored: 1, kept: 0 });
});

test("a subtitle taken in at the path of a removed transcript takes nothing from that transcript's cleanup", async (t) => {
  useLlm(t, fix(["cue 2", "Cue 2."]));
  const { job, srtPath, transcript } = useTranscript(t);
  await translate(job);
  const listed = await changesOf(job);
  const video = path.join(mediaDir, "intake.mkv");
  fs.writeFileSync(video, "video");
  fs.rmSync(srtPath);

  const { embeddedVideoIdentity, publishSubtitleSidecar } = await import("./embedded-subtitles.js");
  const imported = transcript.replace("cue 2", "Cue 2.");
  await publishSubtitleSidecar(video, (await embeddedVideoIdentity(video)).revision, srtPath, imported);

  assert.deepEqual(await changesOf(job), { status: "unrecorded" });
  assert.equal((await restore(job, [2], listed)).body.code, "nothing_to_restore");
  assert.equal(source(srtPath), imported);
});

test("a folder move carries the record of a cleanup to the transcript's new path, once", async () => {
  const { cleanupRecord, moveCleanupRecords, recordCleanup } = await import("./cleanup-records.js");
  const old = path.join(mediaDir, "Serenity", "Talk.eng.srt");
  const kept = path.join(mediaDir, "Anchor", "Talk.eng.srt");
  const moved = (file: string) =>
    file.startsWith(path.join(mediaDir, "Serenity") + path.sep) ? file.replace("Serenity", "Serenity renamed") : null;
  recordCleanup(old, 3, [{ index: 2, before: "cue 2", after: "Cue 2." }]);
  recordCleanup(kept, 3, []);
  const revision = cleanupRecord(old)?.revision;

  assert.equal(moveCleanupRecords(moved), 1);
  assert.equal(moveCleanupRecords(moved), 0);

  assert.equal(cleanupRecord(old), null);
  assert.equal(cleanupRecord(moved(old)!)?.revision, revision);
  assert.notEqual(cleanupRecord(kept), null);
});
