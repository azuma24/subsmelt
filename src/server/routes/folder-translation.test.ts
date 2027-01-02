import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import type { AddressInfo } from "node:net";
import type { FolderTranslationPreview } from "../../shared/translation-batches.js";

const UNREACHABLE_LLM = "http://127.0.0.1:9/v1";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-folder-translation-"));
const media = path.join(root, "media");
const movies = path.join(media, "Movies");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
fs.mkdirSync(path.join(movies, "Extras"), { recursive: true });
fs.mkdirSync(path.join(movies, "Locked"));
fs.mkdirSync(process.env.CONFIG_DIR);
fs.writeFileSync(
  path.join(process.env.CONFIG_DIR, "config.json"),
  JSON.stringify({
    settings: {
      llm_connections: JSON.stringify([{ id: "local", provider: "local", model: "m", endpoint: UNREACHABLE_LLM }]),
      scan_hold_limit: "1",
    },
  }),
);

const srt = (text: string) => `1\n00:00:01,000 --> 00:00:03,000\n${text}\n\n`;
const put = (file: string, content = "") => fs.writeFileSync(path.join(movies, file), content);
put("Serenity.avi");
put("Serenity.en.srt", srt("Take me out to the black"));
put("Anchor.avi");
put("Anchor.fr.srt", srt("Bonjour"));
put("Already.avi");
put("Already.en.srt", srt("Hello"));
put("Already.ja.srt", srt("こんにちは"));
put("Nothing.avi");
put("Pictures.avi");
put("Pictures.sup", "not text");
put("Forced.avi");
put("Forced.en.forced.srt", srt("Signs"));
put("Extras/Bonus.avi");
put("Extras/Bonus.en.srt", srt("Bonus"));
put("Locked/Sealed.avi");
put("Locked/Sealed.en.srt", srt("Sealed"));
fs.chmodSync(path.join(movies, "Locked"), 0o555);
fs.mkdirSync(path.join(media, "Shows"));
fs.writeFileSync(path.join(media, "Shows", "Firefly.mkv"), "not a video");
fs.writeFileSync(path.join(media, "Shows", "Firefly.fr.srt"), srt("Bonjour"));

const { VIDEO_SETTLE_MS } = await import("../embedded-subtitles.js");
const { scanStartsQueue } = await import("../library-scan.js");
scanStartsQueue.enabled = false;
const hasFfmpeg = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);
if (hasFfmpeg) {
  const input = path.join(root, "track.srt");
  fs.writeFileSync(input, srt("Inside the video"));
  execFileSync("ffmpeg", [
    "-nostdin",
    "-v",
    "error",
    ...["-f", "lavfi", "-i", "color=s=16x16:r=1:d=4", "-i", input],
    ...["-map", "0:v", "-c:v", "ffv1", "-map", "1:s", "-metadata:s:s:0", "language=eng", "-c:s", "copy"],
    path.join(movies, "Embedded.mkv"),
  ]);
  await wait(VIDEO_SETTLE_MS + 50);
}

const { default: express } = await import("express");
const { registerJobsRoutes } = await import("./jobs.js");
const { registerTranslationBatchRoutes } = await import("./translation-batches.js");
const db = await import("../db.js");
const queue = await import("../queue.js");
const { folderPolicy, saveFolderSettings } = await import("../folder-settings.js");
const { emptyFolderSettings } = await import("../../shared/folder-settings.js");
await saveFolderSettings(
  {
    ...emptyFolderSettings("Movies"),
    automation: "new_only",
    source: { kind: "language", language: "en", otherLanguages: true },
  },
  media,
);

const app = express();
app.use(express.json());
registerJobsRoutes(app);
registerTranslationBatchRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  queue.requestStop();
  server.closeAllConnections();
  server.close();
  fs.chmodSync(path.join(movies, "Locked"), 0o755);
  fs.rmSync(root, { recursive: true, force: true });
});

async function post(route: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${url}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const japanese = { langCode: "ja", targetLang: "Japanese" };
const preview = async (body: object) =>
  (await post("/api/translation-batches/preview", { folder: "Movies", embedded: true, ...japanese, ...body }))
    .body as unknown as FolderTranslationPreview;

test("a folder outside the media root, or one that is not there, is refused", async () => {
  for (const folder of ["../etc", "/etc", "Movies/../../etc"]) {
    assert.deepEqual(await post("/api/translation-batches/preview", { folder, scope: "folder", ...japanese }), {
      status: 400,
      body: { error: "Folder must be inside the media folder" },
    });
  }
  assert.equal(
    (await post("/api/translation-batches", { folder: "../etc", scope: "folder", ...japanese })).status,
    400,
  );
  assert.equal(
    (await post("/api/translation-batches/preview", { folder: "Gone", scope: "folder", ...japanese })).status,
    404,
  );
  assert.equal(
    (await post("/api/translation-batches/preview", { folder: "Movies", scope: "all", ...japanese })).status,
    400,
  );
});

test("the preview counts each video once, by the source it would read or the reason it has none", async () => {
  const counts = await preview({ scope: "folder" });
  assert.deepEqual(counts.source, { kind: "language", language: "en", otherLanguages: true });
  assert.deepEqual(counts.translate, { sidecar: 1, fallback: 1, embedded: hasFfmpeg ? 1 : 0 });
  assert.deepEqual(counts.skip, { alreadyTarget: 1, alreadyQueued: 0, noSubtitle: 2, pictureOnly: 1, notWritable: 0 });
  assert.equal(counts.videos, hasFfmpeg ? 7 : 6);
  assert.ok(counts.estimate.inputTokens > 0 && counts.estimate.outputTokens > 0);
  assert.equal(counts.estimate.basis, "default");
});

test("this folder only leaves the subfolders out; with subfolders they count", async () => {
  const only = await preview({ scope: "folder" });
  const all = await preview({ scope: "subfolders" });
  assert.equal(all.translate.sidecar, only.translate.sidecar + 1);
  assert.equal(all.skip.notWritable, 1);
  assert.equal(all.videos, only.videos + 2);
});

test("without the embedded switch the tracks inside videos are left alone", async () => {
  const counts = await preview({ scope: "folder", embedded: false });
  assert.equal(counts.translate.embedded, 0);
  if (hasFfmpeg) assert.equal(counts.skip.noSubtitle, 3);
});

test("a subtitle already in the target language is never a source", async () => {
  const english = await preview({ scope: "folder", langCode: "en", targetLang: "English" });
  assert.equal(english.skip.alreadyTarget, 2);
  assert.equal(english.extract, hasFfmpeg ? 1 : 0, "an English track inside the video is saved, not translated");
  assert.deepEqual(english.translate, { sidecar: 0, fallback: 1, embedded: 0 });
});

test("a folder without a source language reads its best subtitle file", async () => {
  const counts = await preview({ folder: "Shows", scope: "folder" });
  assert.deepEqual(counts.source, { kind: "any" });
  assert.deepEqual(counts.translate, { sidecar: 1, fallback: 0, embedded: 0 });
});

test("queueing makes one low-priority batch of files the folder's automation and the scan hold leave alone", async () => {
  assert.equal(folderPolicy(media).leftAlone(path.join(movies, "Serenity.avi"))?.reason, "before_new_only");
  const queued = await post("/api/translation-batches", {
    folder: "Movies",
    scope: "folder",
    embedded: true,
    ...japanese,
  });
  assert.equal(queued.status, 200);
  assert.equal((await post(`/api/translation-batches/${queued.body.batchId}/pause`, {})).status, 200);
  const expected = hasFfmpeg ? 3 : 2;
  assert.equal(queued.body.queued, expected);

  const jobs = db.getJobs().filter((job) => job.batch_id === queued.body.batchId);
  assert.equal(jobs.length, expected);
  assert.ok(jobs.every((job) => job.priority === db.BATCH_PRIORITY && job.status === "pending"));
  assert.deepEqual(
    jobs.map((job) => path.basename(job.srt_path)).sort(),
    [...(hasFfmpeg ? ["Embedded.eng.srt"] : []), "Anchor.fr.srt", "Serenity.en.srt"].sort(),
  );
  if (hasFfmpeg) {
    const embedded = jobs.find((job) => job.source_track !== null);
    assert.ok(embedded);
    assert.equal(fs.existsSync(embedded.srt_path), false, "the track is extracted when the job runs");
  }

  const again = await preview({ scope: "folder" });
  assert.equal(again.skip.alreadyQueued, expected);
  assert.deepEqual(again.translate, { sidecar: 0, fallback: 0, embedded: 0 });
  assert.deepEqual(await post("/api/translation-batches", { folder: "Movies", scope: "folder", ...japanese }), {
    status: 409,
    body: { error: "Nothing in this folder needs translating" },
  });
  assert.equal(db.getJobs().length, expected);
  assert.equal((await post(`/api/translation-batches/${queued.body.batchId}/resume`, {})).status, 200);
  assert.equal(db.countPendingJobs(), expected);
  assert.equal((await post(`/api/translation-batches/${queued.body.batchId}/pause`, {})).status, 200);
});

test("a job reading a track extracts it from the video when it runs", { skip: !hasFfmpeg }, async () => {
  const embedded = db.getJobs().find((job) => job.source_track !== null);
  assert.ok(embedded?.batch_id);
  assert.equal((await post("/api/jobs/run-next", { ids: [embedded.id] })).status, 200);
  assert.equal((await post(`/api/translation-batches/${embedded.batch_id}/resume`, {})).status, 200);
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(embedded.srt_path) && Date.now() < deadline) await wait(20);
  queue.requestStop();
  while (queue.isQueueRunning()) await wait(20);
  assert.match(fs.readFileSync(embedded.srt_path, "utf8"), /Inside the video/);
});

test("a task deleted while its folder is planned refuses the batch instead of failing", async () => {
  const config = await import("../config.js");
  const { queueFolderTranslation } = await import("../folder-translation.js");
  const { lastInsertRowid: taskId } = config.createTask({
    source_lang: "Automatic",
    target_lang: "Korean",
    output_pattern: "{{name}}.{{lang_code}}.srt",
    lang_code: "kor",
  });

  const queued = queueFolderTranslation({ dir: movies, scope: "folder", embedded: false }, { taskId });
  config.deleteTask(taskId);
  const result = await queued;

  assert.equal(result.kind, "rejected");
  assert.ok(result.kind === "rejected");
  assert.equal(result.status, 409);
  assert.match(result.error, /deleted/);
});
