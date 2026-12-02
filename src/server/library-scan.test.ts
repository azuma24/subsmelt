import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-library-scan-"));
const media = path.join(root, "media");
fs.mkdirSync(media);
process.env.MEDIA_DIR = media;
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
const config = await import("./config.js");
const db = await import("./db.js");
const { scanAndEnqueue } = await import("./library-scan.js");
const { dismissScanHold, getScanHold } = await import("./scan-hold.js");
const { requestStop } = await import("./queue.js");
const { transcriptionWork } = await import("./transcription/work.js");
const { VIDEO_SETTLE_MS } = await import("./embedded-subtitles.js");

transcriptionWork.start = () => {};
// Auto-translate starts the queue shortly after a scan commits; no LLM answers here.
after(async () => {
  await delay(200);
  requestStop();
});

function addOneTranslation(folder: string, name: string) {
  const dir = path.join(media, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.mkv`), "video");
  fs.writeFileSync(path.join(dir, `${name}.srt`), "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
}

function addOneTranscription(folder: string, name: string) {
  const dir = path.join(media, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.mkv`), "video");
}

const inFolders = (folders: string[]) => (file: string) =>
  folders.some((folder) => file.startsWith(`${path.join(media, folder)}${path.sep}`));
const jobCount = (...folders: string[]) =>
  db.listJobTaskStatuses().filter((job) => inFolders(folders)(job.srt_path)).length;
const transcriptionCount = (...folders: string[]) =>
  transcriptionWork.store.list().filter((item) => inFolders(folders)(item.input)).length;

function scanOnly(folders: string[], settings: Record<string, string> = {}) {
  config.setSettings({
    scan_mode: "selected",
    scan_folders: JSON.stringify(folders),
    auto_translate: "1",
    scan_hold_limit: "3",
    ...settings,
  });
}

before(async () => {
  for (const task of config.getTasks()) config.deleteTask(task.id);
  config.createTask({
    source_lang: config.AUTO_SOURCE_LANGUAGE,
    target_lang: "zh",
    output_pattern: "{{name}}.zh.srt",
    lang_code: "zh",
  });
  config.setSettings({
    translate_without_video: "off",
    transcription_enabled: "1",
    transcription_backend_url: "http://127.0.0.1:9",
    transcription_missing_subtitle_behavior: "auto_transcribe",
  });
  for (const name of ["One", "Two", "Three"]) addOneTranslation("Movies", name);
  for (const name of ["Four", "Five"]) addOneTranscription("Movies", name);
  addOneTranslation("Downloads", "Episode 1");
  for (const name of ["A", "B", "C"]) addOneTranslation("At limit", name);
  for (const name of ["D", "E"]) addOneTranscription("At limit", name);
  for (const name of ["A", "B", "C", "D", "E"]) addOneTranslation("No limit", name);
  for (const name of ["A", "B", "C", "D"]) addOneTranslation("Queue only", name);
  for (const name of ["E", "F"]) addOneTranscription("Queue only", name);
  for (const name of ["A", "B", "C", "D"]) addOneTranslation("Started", name);
  for (const name of ["A", "B", "C", "D"]) addOneTranslation("Dismissed", name);
  addOneTranscription("Copying", "Settled");
  await delay(VIDEO_SETTLE_MS + 200);
});

test("a scan over the limit starts nothing and holds a summary by top-level folder", async () => {
  scanOnly(["Movies", "Downloads"]);

  const result = await scanAndEnqueue("poll");

  assert.equal(result.newJobs, 0);
  assert.equal(jobCount("Movies", "Downloads"), 0);
  assert.equal(transcriptionCount("Movies", "Downloads"), 0);
  assert.deepEqual(getScanHold(), {
    status: "held",
    scan: {
      limit: 3,
      folders: [
        { folder: "Movies", translations: 3, transcriptions: 2 },
        { folder: "Downloads", translations: 1, transcriptions: 0 },
      ],
    },
  });
});

test("a scan at the limit starts its work and clears the hold", async () => {
  scanOnly(["At limit"], { scan_hold_limit: "5" });

  const result = await scanAndEnqueue("poll");

  assert.equal(result.newJobs, 3);
  assert.equal(transcriptionCount("At limit"), 2);
  assert.deepEqual(getScanHold(), { status: "clear" });
});

test("a limit of 0 turns the hold off", async () => {
  scanOnly(["No limit"], { scan_hold_limit: "0" });

  assert.equal((await scanAndEnqueue("full")).newJobs, 5);
  assert.deepEqual(getScanHold(), { status: "clear" });
});

test("with auto-translate off, new translations do not count toward the limit", async () => {
  scanOnly(["Queue only"], { auto_translate: "0" });

  await scanAndEnqueue("watcher");

  assert.equal(jobCount("Queue only"), 4, "jobs wait in the queue");
  assert.equal(transcriptionCount("Queue only"), 2);
  assert.deepEqual(getScanHold(), { status: "clear" });
});

test("Start runs a held scan once; the next scan is held again", async () => {
  scanOnly(["Started"]);
  await scanAndEnqueue("poll");
  assert.equal(getScanHold().status, "held");

  assert.equal((await scanAndEnqueue("past-hold")).newJobs, 4);
  assert.deepEqual(getScanHold(), { status: "clear" });

  for (const name of ["E", "F", "G", "H"]) addOneTranslation("Started", name);
  await scanAndEnqueue("poll");
  assert.equal(jobCount("Started"), 4);
  assert.equal(getScanHold().status, "held");
});

test("a dismissed hold stays hidden until a scan finds more held work", async () => {
  scanOnly(["Dismissed"]);
  await scanAndEnqueue("poll");
  assert.equal(dismissScanHold().status, "dismissed");

  await scanAndEnqueue("poll");
  assert.equal(getScanHold().status, "dismissed", "the same backlog does not nag again");

  addOneTranslation("Dismissed", "E");
  await scanAndEnqueue("poll");
  const hold = getScanHold();
  assert.equal(hold.status, "held");
  assert.deepEqual(hold.status === "held" && hold.scan.folders, [
    { folder: "Dismissed", translations: 5, transcriptions: 0 },
  ]);
  assert.equal(jobCount("Dismissed"), 0);
});

test("the Scan button shows a dismissed hold again", async () => {
  scanOnly(["Dismissed"]);
  await scanAndEnqueue("poll");
  dismissScanHold();

  await scanAndEnqueue("full");

  assert.equal(getScanHold().status, "held");
});

test("the Scan button leaves a video that is still copying for a later scan", async () => {
  scanOnly(["Copying"]);
  const copying = path.join(media, "Copying", "Copying.mkv");
  fs.writeFileSync(copying, "partial video");

  await scanAndEnqueue("full");

  const queued = transcriptionWork.store.list().map((item) => item.input);
  assert.ok(queued.includes(path.join(media, "Copying", "Settled.mkv")));
  assert.equal(queued.includes(copying), false);
});
