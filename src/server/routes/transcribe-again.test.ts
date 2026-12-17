import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Response } from "express";
import type { TranscribeAgainPlan, TranscriptOnDisk } from "../../shared/transcribe-again.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-again-")));
const mediaDir = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = mediaDir;
fs.mkdirSync(mediaDir, { recursive: true });

const { default: express } = await import("express");
const config = await import("../config.js");
const db = await import("../db.js");
const { registerTranscriptionRoutes } = await import("./transcription.js");
const { transcriptionWork, WorkRunner, WorkStore } = await import("../transcription/work.js");
const { createWorkPlan } = await import("../transcription/work-plan.js");
const { transcribeAgainInput } = await import("../transcription/again-plan.js");
const { contentSha, markTranscribed } = await import("../transcript-marks.js");
const { saveFolderSettings } = await import("../folder-settings.js");
const { emptyFolderSettings } = await import("../../shared/folder-settings.js");
const { scanFolder } = await import("../scanner.js");
const { scanStartsQueue } = await import("../library-scan.js");
const { addSSEClient } = await import("../sse.js");

scanStartsQueue.enabled = false;

for (const task of [...config.getTasks()]) config.deleteTask(task.id);
const taskOf = (target_lang: string, lang_code: string) =>
  Number(
    config.createTask({
      source_lang: config.AUTO_SOURCE_LANGUAGE,
      target_lang,
      output_pattern: `{{name}}.${lang_code}.srt`,
      lang_code,
    }).lastInsertRowid,
  );
const chinese = taskOf("Traditional Chinese", "chi");
const french = taskOf("French", "fra");

const srt = (text: string) => `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;

type Answer = { language: string; text: string; after?: Promise<void> } | { error: string } | "hang";
const backend = { answers: [] as Answer[], requests: 0, lastUpload: "" };
const whisper = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url !== "/transcribe/upload/stream") return res.writeHead(404).end();
  backend.requests++;
  backend.lastUpload = Buffer.concat(chunks).toString("latin1");
  const answer = backend.answers.shift() ?? { error: "no answer was set up" };
  if (answer !== "hang" && "after" in answer) await answer.after;
  if (answer === "hang") return res.writeHead(200, { "Content-Type": "application/x-ndjson" }).write("\n");
  const line =
    "error" in answer
      ? { type: "error", error: answer.error, status: 422 }
      : { type: "result", ok: true, content: srt(answer.text), language: answer.language, segments: 1 };
  res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(`${JSON.stringify(line)}\n`);
});
whisper.listen(0, "127.0.0.1");
await once(whisper, "listening");

const app = express();
app.use(express.json());
registerTranscriptionRoutes(app);
const appServer = app.listen(0, "127.0.0.1");
await once(appServer, "listening");
const appUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
after(() => {
  for (const server of [appServer, whisper]) {
    server.closeAllConnections();
    server.close();
  }
});

config.setSettings({
  transcription_enabled: "1",
  transcription_backend_url: `http://127.0.0.1:${(whisper.address() as AddressInfo).port}`,
  transcription_audio_only_upload: "0",
  transcription_language: "auto",
});

const events: Array<{ event: string; data: Record<string, unknown> }> = [];
const sseClient = Object.assign(new EventEmitter(), {
  writeHead: () => sseClient,
  write: (chunk: string) => {
    const [, event, data] = /^event: (.+)\ndata: (.+)\n\n$/.exec(chunk) ?? [];
    if (event) events.push({ event, data: JSON.parse(data) });
    return true;
  },
});
addSSEClient(sseClient as unknown as Response);
after(() => sseClient.emit("close"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

async function call<T>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${appUrl}${url}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as T };
}

const query = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

async function transcribedFolder(name: string, language: string, opts: { manual?: boolean } = {}) {
  const dir = path.join(mediaDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const video = path.join(dir, "Show.mkv");
  fs.writeFileSync(video, "video");
  if (opts.manual) await saveFolderSettings({ ...emptyFolderSettings(name), automation: "manual" }, mediaDir);
  backend.answers.push({ language, text: "first hearing" });
  const res = await call("POST", "/api/transcribe/work", {
    inputs: [{ kind: "file", input: video, request: { postAction: "transcribe_only" } }],
  });
  assert.equal(res.status, 202);
  await transcriptionWork.idle();
  return { dir, video, file: (file: string) => path.join(dir, file) };
}

function translated(dir: string, source: string, output: string, taskId: number, opts: { edited?: boolean } = {}) {
  const outputPath = path.join(dir, output);
  fs.writeFileSync(outputPath, srt(`translation of ${source}`));
  const id = Number(
    db.createJob({ task_id: taskId, srt_path: path.join(dir, source), output_path: outputPath, video_path: null })
      .lastInsertRowid,
  );
  db.updateJob(id, { status: "translating" });
  assert.equal(db.claimJobOutput(id, outputPath), true);
  db.updateJob(id, { status: "done" });
  if (opts.edited) {
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(outputPath, later, later);
  }
  return id;
}

async function planFor(video: string, transcript: string, language: string) {
  const res = await call<TranscribeAgainPlan>(
    "GET",
    `/api/transcribe/again/plan?${query({ video, transcript, language })}`,
  );
  assert.equal(res.status, 200);
  return res.body;
}

async function againRequest(video: string, transcript: string, language: string, ticked: string[]) {
  const plan = await call<TranscribeAgainPlan>(
    "GET",
    `/api/transcribe/again/plan?${query({ video, transcript, language })}`,
  );
  const files = plan.status === 200 ? [plan.body.transcript, ...plan.body.translations] : [];
  const stampOf = (file: string) => files.find((entry) => entry.path === file)?.stamp ?? "not listed";
  return { video, transcript, language, confirmed: ticked.map((file) => ({ path: file, stamp: stampOf(file) })) };
}

async function transcribeAgain(video: string, transcript: string, language: string, ticked: string[]) {
  const res = await call<{ item: { id: string } }>(
    "POST",
    "/api/transcribe/again",
    await againRequest(video, transcript, language, ticked),
  );
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await transcriptionWork.idle();
  return transcriptionWork.store.get(res.body.item.id);
}

const pendingJobFor = (srtPath: string, outputPath: string) =>
  db.listJobTaskStatuses().find((job) => job.srt_path === srtPath && job.output_path === outputPath)?.status;

async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("did not happen in time");
}

test("a transcript heard as the wrong language is replaced, with the translation made from it", async () => {
  const show = await transcribedFolder("Serenity", "ko");
  const kor = show.file("Show.kor.srt");
  const chiJob = translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese);

  const listed = await call<{ transcripts: TranscriptOnDisk[] }>(
    "GET",
    `/api/transcribe/again?${query({ video: show.video })}`,
  );
  assert.deepEqual(
    listed.body.transcripts.map(({ name, language, editedSince }) => ({ name, language, editedSince })),
    [{ name: "Show.kor.srt", language: "ko", editedSince: false }],
  );
  const plan = await planFor(show.video, kor, "ja");
  assert.equal(plan.newName, "Show.jpn.srt");
  assert.equal(plan.blocker, null);
  assert.deepEqual(
    plan.translations.map(({ name, editedSince }) => ({ name, editedSince })),
    [{ name: "Show.chi.srt", editedSince: false }],
  );

  backend.answers.push({ language: "ja", text: "second hearing" });
  const item = await transcribeAgain(show.video, kor, "ja", [kor, show.file("Show.chi.srt")]);

  assert.equal(item?.status, "succeeded", item?.error);
  assert.match(fs.readFileSync(show.file("Show.jpn.srt"), "utf8"), /second hearing/);
  assert.equal(fs.existsSync(kor), false);
  assert.equal(fs.existsSync(show.file("Show.chi.srt")), false);
  assert.equal(db.getJob(chiJob), undefined);
  assert.equal(pendingJobFor(show.file("Show.jpn.srt"), show.file("Show.chi.srt")), "pending");
  const done = events.find(
    ({ event, data }) => event === "transcription:work" && data.id === item?.id && data.replaced,
  );
  assert.deepEqual(done?.data.replaced, {
    from: "Show.kor.srt",
    to: "Show.jpn.srt",
    removed: ["Show.chi.srt"],
    kept: [],
    queued: 2,
  });
});

test("picking the same language again writes the transcript over and retranslates", async () => {
  const show = await transcribedFolder("Serenity Again", "ko");
  const kor = show.file("Show.kor.srt");
  translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese);

  backend.answers.push({ language: "ko", text: "second hearing" });
  const item = await transcribeAgain(show.video, kor, "ko", [kor, show.file("Show.chi.srt")]);

  assert.equal(item?.status, "succeeded", item?.error);
  assert.match(fs.readFileSync(kor, "utf8"), /second hearing/);
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.kor.srt", "Show.mkv"]);
  assert.equal(pendingJobFor(kor, show.file("Show.chi.srt")), "pending");
});

test("a failed transcription removes nothing", async () => {
  const show = await transcribedFolder("Anchor", "ko");
  const kor = show.file("Show.kor.srt");
  const chiJob = translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese);
  const before = fs.readFileSync(kor, "utf8");

  backend.answers.push({ error: "The audio could not be decoded" });
  const item = await transcribeAgain(show.video, kor, "ja", [kor, show.file("Show.chi.srt")]);

  assert.equal(item?.status, "failed");
  assert.equal(fs.readFileSync(kor, "utf8"), before);
  assert.equal(fs.existsSync(show.file("Show.chi.srt")), true);
  assert.equal(db.getJob(chiJob)?.status, "done");
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.chi.srt", "Show.kor.srt", "Show.mkv"]);
});

test("a stopped transcription removes nothing", async () => {
  const show = await transcribedFolder("Anchor Stop", "ko");
  const kor = show.file("Show.kor.srt");
  const chiJob = translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese);
  const requests = backend.requests;

  backend.answers.push("hang");
  const res = await call<{ item: { id: string } }>(
    "POST",
    "/api/transcribe/again",
    await againRequest(show.video, kor, "ja", [kor, show.file("Show.chi.srt")]),
  );
  assert.equal(res.status, 202);
  await until(() => backend.requests > requests);
  assert.equal((await call("POST", `/api/transcribe/work/${res.body.item.id}/cancel`)).status, 200);
  await transcriptionWork.idle();

  assert.equal(transcriptionWork.store.get(res.body.item.id)?.status, "cancelled");
  assert.equal(db.getJob(chiJob)?.status, "done");
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.chi.srt", "Show.kor.srt", "Show.mkv"]);
});

test("a translation edited since it was made is kept unless ticked", async () => {
  const show = await transcribedFolder("Serenity Edited", "ko", { manual: true });
  const kor = show.file("Show.kor.srt");
  translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese, { edited: true });
  translated(show.dir, "Show.kor.srt", "Show.fra.srt", french);

  const plan = await planFor(show.video, kor, "ja");
  assert.deepEqual(
    plan.translations.map(({ name, editedSince }) => ({ name, editedSince })),
    [
      { name: "Show.chi.srt", editedSince: true },
      { name: "Show.fra.srt", editedSince: false },
    ],
  );

  backend.answers.push({ language: "ja", text: "second hearing" });
  const item = await transcribeAgain(show.video, kor, "ja", [kor, show.file("Show.fra.srt")]);

  assert.equal(item?.status, "succeeded", item?.error);
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.chi.srt", "Show.jpn.srt", "Show.mkv"]);
  assert.deepEqual(item?.replaced, {
    from: "Show.kor.srt",
    to: "Show.jpn.srt",
    removed: ["Show.fra.srt"],
    kept: ["Show.chi.srt"],
    queued: 0,
  });
  const preview = await scanFolder(false);
  const jpn = preview.files.flatMap((file) => file.subtitles).find((sub) => sub.srtPath === show.file("Show.jpn.srt"));
  assert.deepEqual(
    jpn?.tasks.map(({ langCode, status, outputExists }) => ({ langCode, status, outputExists })),
    [
      { langCode: "chi", status: "skipped", outputExists: true },
      { langCode: "fra", status: "new", outputExists: false },
    ],
  );
});

test("a translation edited while Whisper listens again is kept", async () => {
  const show = await transcribedFolder("Anchor Busy", "ko");
  const kor = show.file("Show.kor.srt");
  const chiJob = translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese);
  let answer = () => {};
  const requests = backend.requests;
  backend.answers.push({ language: "ja", text: "second hearing", after: new Promise((resolve) => (answer = resolve)) });
  const res = await call<{ item: { id: string } }>(
    "POST",
    "/api/transcribe/again",
    await againRequest(show.video, kor, "ja", [kor, show.file("Show.chi.srt")]),
  );
  assert.equal(res.status, 202);
  await until(() => backend.requests > requests);
  fs.writeFileSync(show.file("Show.chi.srt"), srt("fixed by hand"));
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(show.file("Show.chi.srt"), later, later);
  answer();
  await transcriptionWork.idle();

  assert.deepEqual(transcriptionWork.store.get(res.body.item.id)?.replaced?.kept, ["Show.chi.srt"]);
  assert.match(fs.readFileSync(show.file("Show.chi.srt"), "utf8"), /fixed by hand/);
  assert.equal(fs.existsSync(kor), false);
  assert.equal(db.getJob(chiJob), undefined);
});

test("a subtitle SubSmelt did not make is never listed, replaced or removed", async () => {
  const show = await transcribedFolder("Anchor Own", "ko");
  const kor = show.file("Show.kor.srt");
  const own = show.file("Show.eng.srt");
  fs.writeFileSync(own, srt("typed by hand"));
  fs.writeFileSync(show.file("Show.chi.srt"), srt("bought with the video"));
  const skipped = Number(
    db.createJob({
      task_id: chinese,
      srt_path: kor,
      output_path: show.file("Show.chi.srt"),
      video_path: null,
    }).lastInsertRowid,
  );
  db.updateJob(skipped, { status: "skipped" });

  const listed = await call<{ transcripts: TranscriptOnDisk[] }>(
    "GET",
    `/api/transcribe/again?${query({ video: show.video })}`,
  );
  assert.deepEqual(
    listed.body.transcripts.map(({ name }) => name),
    ["Show.kor.srt"],
  );
  assert.deepEqual((await planFor(show.video, kor, "ja")).translations, []);
  const refused = await call("GET", `/api/transcribe/again/plan?${query({ video: show.video, transcript: own })}`);
  assert.equal(refused.status, 404);
  const ownAgain = await call("POST", "/api/transcribe/again", await againRequest(show.video, own, "ja", [own]));
  assert.equal(ownAgain.status, 404);
  const sneaked = await call(
    "POST",
    "/api/transcribe/again",
    await againRequest(show.video, kor, "ja", [kor, show.file("Show.chi.srt")]),
  );
  assert.equal(sneaked.status, 409);
  const requests = backend.requests;
  await transcriptionWork.idle();
  assert.equal(backend.requests, requests);
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.chi.srt", "Show.eng.srt", "Show.kor.srt", "Show.mkv"]);
});

test("a picked language whose name another file holds is refused before anything runs", async () => {
  const show = await transcribedFolder("Serenity Taken", "ko");
  const kor = show.file("Show.kor.srt");
  fs.writeFileSync(show.file("Show.jpn.srt"), srt("typed by hand"));

  assert.deepEqual((await planFor(show.video, kor, "ja")).blocker, { code: "target_exists", name: "Show.jpn.srt" });
  const res = await call<{ code: string }>(
    "POST",
    "/api/transcribe/again",
    await againRequest(show.video, kor, "ja", [kor]),
  );
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "target_exists");
  assert.match(fs.readFileSync(show.file("Show.jpn.srt"), "utf8"), /typed by hand/);
});

test("a translation still waiting to run from the transcript is refused with what to do", async () => {
  const show = await transcribedFolder("Anchor Waiting", "ko");
  const kor = show.file("Show.kor.srt");
  db.createJob({ task_id: chinese, srt_path: kor, output_path: show.file("Show.chi.srt"), video_path: null });

  assert.deepEqual((await planFor(show.video, kor, "ja")).blocker, {
    code: "translation_active",
    name: "Show.chi.srt",
  });
  const res = await call<{ code: string; error: string }>(
    "POST",
    "/api/transcribe/again",
    await againRequest(show.video, kor, "ja", [kor]),
  );
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "translation_active");
  assert.match(res.body.error, /stop it first/);
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.kor.srt", "Show.mkv"]);
});

const asWritten = (file: string) => ({ path: file, sha256: contentSha(fs.readFileSync(file)) });

async function restart(file: string) {
  const store = new WorkStore(file, createWorkPlan);
  store.recover();
  const runner = new WorkRunner(store);
  runner.start();
  await runner.idle();
  return store;
}

test("a crash after the new transcript is written finishes the replacement at the next start", async () => {
  const show = await transcribedFolder("Serenity Crash", "ko");
  const kor = show.file("Show.kor.srt");
  translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese);
  const input = transcribeAgainInput(await againRequest(show.video, kor, "ja", [kor, show.file("Show.chi.srt")]));
  const file = path.join(root, "crashed-after-write.json");
  fs.writeFileSync(show.file("Show.jpn.srt"), srt("second hearing"));
  markTranscribed(show.file("Show.jpn.srt"));
  const before = new WorkStore(file, createWorkPlan);
  const [crashed] = before.enqueue([input]);
  before.update(crashed.id, { status: "running", written: asWritten(show.file("Show.jpn.srt")) });

  backend.answers.push({ language: "ja", text: "third hearing" });
  const after = await restart(file);

  assert.equal(after.get(crashed.id)?.status, "succeeded", after.get(crashed.id)?.error);
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.jpn.srt", "Show.mkv"]);
  assert.match(fs.readFileSync(show.file("Show.jpn.srt"), "utf8"), /third hearing/);
});

test("a crash before the old files are removed removes them at the next start, once", async () => {
  const show = await transcribedFolder("Anchor Crash", "ko");
  const kor = show.file("Show.kor.srt");
  const chiJob = translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese);
  const input = transcribeAgainInput(await againRequest(show.video, kor, "ja", [kor, show.file("Show.chi.srt")]));
  const file = path.join(root, "crashed-before-removal.json");
  fs.writeFileSync(show.file("Show.jpn.srt"), srt("second hearing"));
  markTranscribed(show.file("Show.jpn.srt"));
  fs.rmSync(show.file("Show.chi.srt"));
  const before = new WorkStore(file, createWorkPlan);
  const [crashed] = before.enqueue([input]);
  before.update(crashed.id, { status: "running", outputPath: show.file("Show.jpn.srt"), artifactReady: true });
  const requests = backend.requests;

  const after = await restart(file);

  assert.equal(after.get(crashed.id)?.status, "succeeded", after.get(crashed.id)?.error);
  assert.equal(backend.requests, requests, "Whisper is not asked again");
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.jpn.srt", "Show.mkv"]);
  assert.equal(db.getJob(chiJob), undefined);
  assert.match(fs.readFileSync(show.file("Show.jpn.srt"), "utf8"), /second hearing/);

  await restart(file);
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.jpn.srt", "Show.mkv"]);
});

test("a crash after the same-language transcript is written ends as a run without one", async () => {
  const show = await transcribedFolder("Serenity Same Crash", "ko");
  const kor = show.file("Show.kor.srt");
  translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese);
  const input = transcribeAgainInput(await againRequest(show.video, kor, "ko", [kor, show.file("Show.chi.srt")]));
  const file = path.join(root, "crashed-same-language.json");
  fs.writeFileSync(kor, srt("second hearing"));
  markTranscribed(kor);
  const before = new WorkStore(file, createWorkPlan);
  const [crashed] = before.enqueue([input]);
  before.update(crashed.id, { status: "running", written: asWritten(kor) });

  backend.answers.push({ language: "ko", text: "third hearing" });
  const after = await restart(file);

  assert.equal(after.get(crashed.id)?.status, "succeeded", after.get(crashed.id)?.error);
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.kor.srt", "Show.mkv"]);
  assert.match(fs.readFileSync(kor, "utf8"), /third hearing/);
});

test("a transcript the person changed after a crash is not written over at the next start", async () => {
  const show = await transcribedFolder("Anchor Changed Crash", "ko");
  const kor = show.file("Show.kor.srt");
  const jpn = show.file("Show.jpn.srt");
  const input = transcribeAgainInput(await againRequest(show.video, kor, "ja", [kor]));
  const file = path.join(root, "crashed-then-changed.json");
  fs.writeFileSync(jpn, srt("second hearing"));
  const before = new WorkStore(file, createWorkPlan);
  const [crashed] = before.enqueue([input]);
  before.update(crashed.id, { status: "running", written: asWritten(jpn) });
  fs.writeFileSync(jpn, srt("fixed by hand"));

  backend.answers.push({ language: "ja", text: "third hearing" });
  await restart(file);

  assert.match(fs.readFileSync(jpn, "utf8"), /fixed by hand/);
});

test("a transcript put under the new name while Whisper listens is not written over", async () => {
  const show = await transcribedFolder("Serenity Put Back", "ko");
  const kor = show.file("Show.kor.srt");
  const jpn = show.file("Show.jpn.srt");
  let answer = () => {};
  const requests = backend.requests;
  backend.answers.push({ language: "ja", text: "second hearing", after: new Promise((resolve) => (answer = resolve)) });
  const res = await call<{ item: { id: string } }>(
    "POST",
    "/api/transcribe/again",
    await againRequest(show.video, kor, "auto", [kor]),
  );
  assert.equal(res.status, 202);
  await until(() => backend.requests > requests);
  fs.writeFileSync(jpn, srt("an earlier hearing"));
  markTranscribed(jpn);
  answer();
  await transcriptionWork.idle();

  const item = transcriptionWork.store.get(res.body.item.id);
  assert.equal(item?.status, "succeeded", item?.error);
  assert.match(fs.readFileSync(jpn, "utf8"), /an earlier hearing/);
  assert.match(fs.readFileSync(show.file("Show.srt"), "utf8"), /second hearing/);
  assert.equal(fs.existsSync(kor), false);
});

test("transcribing again in the same language asks Whisper to listen afresh, not for its saved answer", async () => {
  const show = await transcribedFolder("Anchor Same Language", "ko");
  const kor = show.file("Show.kor.srt");
  assert.doesNotMatch(backend.lastUpload, /"force_recognition":true/);

  backend.answers.push({ language: "ko", text: "second hearing" });
  const item = await transcribeAgain(show.video, kor, "ko", [kor]);

  assert.equal(item?.status, "succeeded", item?.error);
  assert.match(backend.lastUpload, /"force_recognition":true/);
  assert.match(fs.readFileSync(kor, "utf8"), /second hearing/);
});

test("the file a replacement records as its own is the corrected one left on disk", async () => {
  const rule = { id: "hearing", find: "hearing", replace: "Hearing", stage: "source", match: "word" };
  const list = { id: "caps", name: "Caps", enabled: true, paths: [""] };
  const rules = [{ ...list, rules: [{ ...rule, caseSensitive: true, languages: [], enabled: true }] }];
  const show = await transcribedFolder("Serenity Corrected", "ko");
  const kor = show.file("Show.kor.srt");
  config.setSettings({ correction_rule_sets: JSON.stringify(rules) });
  try {
    backend.answers.push({ language: "ja", text: "second hearing" });
    const item = await transcribeAgain(show.video, kor, "ja", [kor]);

    const bytes = fs.readFileSync(show.file("Show.jpn.srt"));
    assert.match(bytes.toString("utf8"), /second Hearing/);
    assert.deepEqual(item?.written, { path: show.file("Show.jpn.srt"), sha256: contentSha(bytes) });
  } finally {
    config.setSettings({ correction_rule_sets: "[]" });
  }
});

test("once its transcript is written, a replacement cannot be stopped halfway", () => {
  const file = path.join(root, "stop-after-write.json");
  const store = new WorkStore(file);
  const replace = { transcript: { path: "/media/Show.kor.srt", stamp: "1:1" }, translations: [] };
  const [item] = store.enqueue([{ kind: "file", input: "/media/Show.mkv", request: { replace } }]);
  const runner = new WorkRunner(store);
  assert.equal(runner.cancel(item.id), true, "before the transcript is written it stops");
  const [written] = store.enqueue([{ kind: "file", input: "/media/Show.mkv", request: { replace } }]);
  store.update(written.id, { outputPath: "/media/Show.jpn.srt", artifactReady: true });
  assert.equal(runner.cancel(written.id), false);
  assert.equal(store.get(written.id)?.status, "queued");
});

test("a file the person never allowed is not written over under the fallback name either", async () => {
  const show = await transcribedFolder("Anchor Fallback", "ko");
  const kor = show.file("Show.kor.srt");
  fs.writeFileSync(show.file("Show.jpn.srt"), srt("typed by hand"));
  fs.writeFileSync(show.file("Show.srt"), srt("also typed by hand"));

  backend.answers.push({ language: "ja", text: "second hearing" });
  const item = await transcribeAgain(show.video, kor, "auto", [kor]);

  assert.equal(item?.status, "failed");
  assert.match(item?.error ?? "", /Show\.srt is already there/);
  assert.match(fs.readFileSync(show.file("Show.srt"), "utf8"), /also typed by hand/);
  assert.match(fs.readFileSync(show.file("Show.jpn.srt"), "utf8"), /typed by hand/);
  assert.match(fs.readFileSync(kor, "utf8"), /first hearing/);
});

test("a file changed after the list was shown is refused until the person looks again", async () => {
  const show = await transcribedFolder("Serenity Shown", "ko");
  const kor = show.file("Show.kor.srt");
  translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese);
  const request = await againRequest(show.video, kor, "ja", [kor, show.file("Show.chi.srt")]);
  fs.writeFileSync(show.file("Show.chi.srt"), srt("fixed by hand"));

  const res = await call<{ code: string }>("POST", "/api/transcribe/again", request);

  assert.equal(res.status, 409);
  assert.equal(res.body.code, "plan_changed");
  assert.match(fs.readFileSync(show.file("Show.chi.srt"), "utf8"), /fixed by hand/);
});

test("an edited translation ticked for removal is still kept when it changes again during the run", async () => {
  const show = await transcribedFolder("Anchor Ticked", "ko");
  const kor = show.file("Show.kor.srt");
  translated(show.dir, "Show.kor.srt", "Show.chi.srt", chinese, { edited: true });
  let answer = () => {};
  const requests = backend.requests;
  backend.answers.push({ language: "ja", text: "second hearing", after: new Promise((resolve) => (answer = resolve)) });
  const res = await call<{ item: { id: string } }>(
    "POST",
    "/api/transcribe/again",
    await againRequest(show.video, kor, "ja", [kor, show.file("Show.chi.srt")]),
  );
  assert.equal(res.status, 202);
  await until(() => backend.requests > requests);
  fs.writeFileSync(show.file("Show.chi.srt"), srt("fixed by hand again"));
  answer();
  await transcriptionWork.idle();

  assert.deepEqual(transcriptionWork.store.get(res.body.item.id)?.replaced?.kept, ["Show.chi.srt"]);
  assert.match(fs.readFileSync(show.file("Show.chi.srt"), "utf8"), /fixed by hand again/);
});

test("the new transcript may take the name of a translation made from the old one, once that is ticked", async () => {
  const japanese = taskOf("Japanese", "jpn");
  try {
    const show = await transcribedFolder("Serenity Same Name", "ko");
    const kor = show.file("Show.kor.srt");
    const jpnJob = translated(show.dir, "Show.kor.srt", "Show.jpn.srt", japanese);

    assert.equal((await planFor(show.video, kor, "ja")).blocker, null);
    const unticked = await call<{ code: string }>(
      "POST",
      "/api/transcribe/again",
      await againRequest(show.video, kor, "ja", [kor]),
    );
    assert.equal(unticked.status, 400);
    assert.equal(unticked.body.code, "replace_not_confirmed");

    backend.answers.push({ language: "ja", text: "second hearing" });
    const item = await transcribeAgain(show.video, kor, "ja", [kor, show.file("Show.jpn.srt")]);

    assert.equal(item?.status, "succeeded", item?.error);
    assert.deepEqual(item?.replaced?.removed, ["Show.jpn.srt"]);
    assert.match(fs.readFileSync(show.file("Show.jpn.srt"), "utf8"), /second hearing/);
    assert.equal(fs.existsSync(kor), false);
    assert.equal(db.getJob(jpnJob), undefined);
  } finally {
    config.deleteTask(japanese);
  }
});

test("a file a transcription once wrote, put back by hand with an older time, is not taken for SubSmelt's", async () => {
  const show = await transcribedFolder("Anchor Restored", "ko");
  const kor = show.file("Show.kor.srt");
  fs.writeFileSync(kor, srt("restored from a backup"));
  const earlier = new Date(Date.now() - 3_600_000);
  fs.utimesSync(kor, earlier, earlier);

  const listed = await call<{ transcripts: TranscriptOnDisk[] }>(
    "GET",
    `/api/transcribe/again?${query({ video: show.video })}`,
  );
  assert.deepEqual(listed.body.transcripts, []);
});

test("paths outside the media folder, in another folder, or a language that is not one are refused", async () => {
  const show = await transcribedFolder("Serenity Paths", "ko");
  const kor = show.file("Show.kor.srt");
  const elsewhere = path.join(mediaDir, "Anchor Elsewhere");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.copyFileSync(kor, path.join(elsewhere, "Show.kor.srt"));
  const plan = (fields: Record<string, string>) => call("GET", `/api/transcribe/again/plan?${query(fields)}`);

  assert.equal((await plan({ video: "/etc/hosts", transcript: kor })).status, 400);
  assert.equal((await plan({ video: show.video, transcript: path.join(root, "data", "Show.kor.srt") })).status, 400);
  assert.equal((await plan({ video: show.video, transcript: path.join(elsewhere, "Show.kor.srt") })).status, 404);
  assert.equal((await plan({ video: show.video, transcript: kor, language: "../ja" })).status, 400);
  const sideways = await againRequest(`${show.dir}/../Serenity Paths/Show.mkv`, kor, "ja", [kor]);
  backend.answers.push({ language: "ja", text: "second hearing" });
  assert.equal((await call("POST", "/api/transcribe/again", sideways)).status, 202);
  await transcriptionWork.idle();
  assert.deepEqual(fs.readdirSync(show.dir).sort(), ["Show.jpn.srt", "Show.mkv"]);
});

test("auto-detect never writes over another transcript SubSmelt made earlier that was not ticked", async () => {
  const show = await transcribedFolder("Anchor Earlier", "ko");
  const kor = show.file("Show.kor.srt");
  fs.writeFileSync(show.file("Show.jpn.srt"), srt("an earlier hearing"));
  markTranscribed(show.file("Show.jpn.srt"));
  const earlier = new Date(Date.now() - 3_600_000);
  fs.utimesSync(show.file("Show.jpn.srt"), earlier, earlier);

  backend.answers.push({ language: "ja", text: "second hearing" });
  const item = await transcribeAgain(show.video, kor, "auto", [kor]);

  assert.equal(item?.status, "succeeded", item?.error);
  assert.match(fs.readFileSync(show.file("Show.jpn.srt"), "utf8"), /an earlier hearing/);
  assert.match(fs.readFileSync(show.file("Show.srt"), "utf8"), /second hearing/);
  assert.equal(fs.existsSync(kor), false);
});
