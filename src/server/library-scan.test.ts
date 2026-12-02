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
const { hideHeldFolders, getScanHold } = await import("./scan-hold.js");
const { markTopFoldersSeen, saveFolderSettings } = await import("./folder-settings.js");
const { emptyFolderSettings } = await import("../shared/folder-settings.js");
const { previewLibraryScan } = await import("./library-scan.js");
type FolderSettingsInput = import("../shared/folder-settings.js").FolderSettingsInput;
const { requestStop } = await import("./queue.js");
const { createBatch } = await import("./translation-batches.js");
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

const folderSettings = (folder: string, settings: Partial<FolderSettingsInput>) =>
  saveFolderSettings({ ...emptyFolderSettings(folder), ...settings }, media);
const heldFolders = () => getScanHold().folders.map(({ folder, reason, notice }) => ({ folder, reason, notice }));
const leftAloneIn = async (folder: string) =>
  (await previewLibraryScan()).files
    .filter((file) => inFolders([folder])(file.videoPath ?? file.subtitles[0].srtPath))
    .map((file) => [path.basename(file.videoPath ?? file.subtitles[0].srtPath), file.leftAlone?.reason ?? null]);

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
  for (const name of ["A", "B", "C", "D"]) addOneTranslation("Also held", name);
  for (const name of ["A", "B", "C", "D"]) addOneTranslation("Fresh big", name);
  addOneTranslation("Fresh small", "A");
  for (const name of ["Alien", "Brazil", "Casablanca"]) addOneTranslation("Archive", name);
  addOneTranscription("Archive", "Dune");
  for (const name of ["Alien", "Brazil"]) addOneTranslation("Hands off", name);
  addOneTranscription("Hands off", "Casablanca");
  addOneTranscription("Quiet", "Silent film");
  addOneTranscription("Quiet/Talkies", "Jazz Singer");
  addOneTranscription("Loud", "Concert");
  addOneTranscription("Copying", "Settled");
  for (const batch of ["1", "2", "3"]) {
    addOneTranslation(`Trickle/${batch}`, "Episode");
    addOneTranscription(`Trickle/${batch}`, "Special");
    addOneTranslation(`Finished/${batch}`, "Episode");
    addOneTranscription(`Finished/${batch}`, "Special");
  }
  for (const name of ["Alien", "Brazil", "Casablanca", "Dune"]) addOneTranslation("Upgraded", name);
  for (const name of ["Alien", "Brazil", "Casablanca", "Dune", "Eraserhead"]) addOneTranslation("Flooded", name);
  markTopFoldersSeen([
    "Flooded",
    "Movies",
    "Downloads",
    "Started",
    "Also held",
    "Dismissed",
    "Archive",
    "Hands off",
    "Trickle",
    "Finished",
  ]);
  await delay(VIDEO_SETTLE_MS + 200);
});

test("a folder over the limit waits while the other folders in the same scan start", async () => {
  scanOnly(["Movies", "Downloads"]);

  const result = await scanAndEnqueue("poll");

  assert.equal(result.newJobs, 1);
  assert.equal(jobCount("Movies"), 0);
  assert.equal(transcriptionCount("Movies"), 0);
  assert.equal(jobCount("Downloads"), 1);
  assert.deepEqual(getScanHold(), {
    limit: 3,
    folders: [{ folder: "Movies", reason: "over_limit", translations: 3, transcriptions: 2, notice: "shown" }],
  });
});

test("a scan at the limit starts its work and holds nothing", async () => {
  scanOnly(["At limit"], { scan_hold_limit: "5" });

  const result = await scanAndEnqueue("poll");

  assert.equal(result.newJobs, 3);
  assert.equal(transcriptionCount("At limit"), 2);
  assert.deepEqual(getScanHold().folders, []);
});

test("a limit of 0 turns the hold off", async () => {
  scanOnly(["No limit"], { scan_hold_limit: "0" });

  assert.equal((await scanAndEnqueue("full")).newJobs, 5);
  assert.deepEqual(getScanHold().folders, []);
});

test("with auto-translate off, new translations do not count toward the limit", async () => {
  scanOnly(["Queue only"], { auto_translate: "0" });

  await scanAndEnqueue("watcher");

  assert.equal(jobCount("Queue only"), 4, "jobs wait in the queue");
  assert.equal(transcriptionCount("Queue only"), 2);
  assert.deepEqual(getScanHold().folders, []);
});

test("Start for one held folder runs it once and leaves the other held folder waiting", async () => {
  scanOnly(["Started", "Also held"]);
  await scanAndEnqueue("poll");
  assert.deepEqual(
    heldFolders().map(({ folder }) => folder),
    ["Also held", "Started"],
  );

  assert.equal((await scanAndEnqueue("past-hold", undefined, ["Started"])).newJobs, 4);
  assert.equal(jobCount("Also held"), 0);
  assert.deepEqual(heldFolders(), [{ folder: "Also held", reason: "over_limit", notice: "shown" }]);

  for (const name of ["E", "F", "G", "H"]) addOneTranslation("Started", name);
  await scanAndEnqueue("poll");
  assert.equal(jobCount("Started"), 4);
  assert.deepEqual(
    heldFolders().map(({ folder }) => folder),
    ["Also held", "Started"],
  );

  assert.equal((await scanAndEnqueue("past-hold")).newJobs, 8, "Start all");
  assert.deepEqual(heldFolders(), []);
});

test("a dismissed folder stays hidden until a scan finds more of its held work", async () => {
  scanOnly(["Dismissed"]);
  await scanAndEnqueue("poll");
  assert.deepEqual(hideHeldFolders("all").folders[0].notice, "hidden");

  await scanAndEnqueue("poll");
  assert.equal(getScanHold().folders[0].notice, "hidden", "the same backlog does not nag again");

  addOneTranslation("Dismissed", "E");
  await scanAndEnqueue("poll");
  assert.deepEqual(getScanHold().folders, [
    { folder: "Dismissed", reason: "over_limit", translations: 5, transcriptions: 0, notice: "shown" },
  ]);
  assert.equal(jobCount("Dismissed"), 0);
});

test("the Scan button shows a dismissed folder again", async () => {
  scanOnly(["Dismissed"]);
  await scanAndEnqueue("poll");
  hideHeldFolders(["Dismissed"]);

  await scanAndEnqueue("full");

  assert.equal(getScanHold().folders[0].notice, "shown");
});

test("a big folder no scan has seen waits as new, and a small one follows the global settings", async () => {
  scanOnly(["Fresh big", "Fresh small"]);

  await scanAndEnqueue("poll");
  await scanAndEnqueue("poll");

  assert.deepEqual(heldFolders(), [{ folder: "Fresh big", reason: "new_folder", notice: "shown" }]);
  assert.equal(jobCount("Fresh big"), 0);
  assert.equal(jobCount("Fresh small"), 1);
});

test("a folder that arrives a few files per poll is held once its waiting work passes the limit", async () => {
  scanOnly(["Trickle/1"]);
  await scanAndEnqueue("poll");
  assert.deepEqual(heldFolders(), []);
  assert.equal(jobCount("Trickle") + transcriptionCount("Trickle"), 2);

  scanOnly(["Trickle/1", "Trickle/2"]);
  await scanAndEnqueue("poll");

  assert.deepEqual(getScanHold().folders, [
    { folder: "Trickle", reason: "over_limit", translations: 1, transcriptions: 1, notice: "shown" },
  ]);
  assert.equal(jobCount("Trickle") + transcriptionCount("Trickle"), 2, "the work queued earlier is left as it is");
});

test("a folder whose earlier work has finished starts its next few files", async () => {
  scanOnly(["Finished/1"]);
  await scanAndEnqueue("poll");
  for (const job of db.listJobTaskStatuses().filter((job) => inFolders(["Finished"])(job.srt_path))) {
    fs.writeFileSync(job.output_path, "1\n00:00:01,000 --> 00:00:02,000\n你好\n");
    db.updateJob(job.id, { status: "done" });
  }
  for (const item of transcriptionWork.store.list().filter((item) => inFolders(["Finished"])(item.input))) {
    fs.writeFileSync(item.input.replace(/\.mkv$/, ".zh.srt"), "1\n00:00:01,000 --> 00:00:02,000\n你好\n");
    transcriptionWork.store.update(item.id, { status: "succeeded" });
  }

  scanOnly(["Finished/1", "Finished/2"]);
  await scanAndEnqueue("poll");

  assert.deepEqual(heldFolders(), []);
  assert.equal(jobCount("Finished/2") + transcriptionCount("Finished/2"), 2);
});

test("jobs left over from before new files only don't hold back a new movie", async () => {
  scanOnly(["Flooded"]);
  const [task] = config.getTasks();
  for (const name of ["Alien", "Brazil", "Casablanca", "Dune", "Eraserhead"]) {
    const srt = path.join(media, "Flooded", `${name}.srt`);
    db.createJob({
      task_id: task.id,
      srt_path: srt,
      output_path: srt.replace(/\.srt$/, ".zh.srt"),
      video_path: null,
      status: "pending",
    });
  }
  await folderSettings("Flooded", { automation: "new_only", noSubtitle: "inherit" });

  addOneTranslation("Flooded", "Fargo");
  await delay(VIDEO_SETTLE_MS + 200);
  await scanAndEnqueue("poll");

  assert.deepEqual(heldFolders(), []);
  assert.equal(jobCount("Flooded"), 6, "the new movie is queued beside the five left over");
});

test("a big folder translation doesn't hold back the folder's next new file", async () => {
  scanOnly(["Batched"]);
  const [task] = config.getTasks();
  const batchId = createBatch({ folder: "Batched", scope: "subfolders", taskId: task.id });
  for (const name of ["Alien", "Brazil", "Casablanca", "Dune", "Eraserhead"]) {
    addOneTranslation("Batched", name);
    const srt = path.join(media, "Batched", `${name}.srt`);
    db.createJob({
      task_id: task.id,
      srt_path: srt,
      output_path: srt.replace(/\.srt$/, ".zh.srt"),
      video_path: srt.replace(/\.srt$/, ".mkv"),
      batch_id: batchId,
    });
  }

  addOneTranslation("Batched", "Fargo");
  await scanAndEnqueue("poll");

  assert.deepEqual(heldFolders(), []);
  assert.equal(jobCount("Batched"), 6, "the new movie is queued beside the batch");
});

test("after an upgrade, a big folder that already has jobs is held over the limit, not as new", async () => {
  const [task] = config.getTasks();
  const alien = path.join(media, "Upgraded", "Alien.srt");
  db.createJob({ task_id: task.id, srt_path: alien, output_path: `${alien}.zh.srt`, video_path: null, status: "done" });
  for (const name of ["Eraserhead", "Fargo"]) addOneTranslation("Upgraded", name);
  scanOnly(["Upgraded"]);

  await scanAndEnqueue("poll");

  assert.deepEqual(heldFolders(), [{ folder: "Upgraded", reason: "over_limit", notice: "shown" }]);
});

test("new files only leaves the backlog alone and handles what arrives after", async () => {
  scanOnly(["Archive"], { scan_hold_limit: "50" });
  await folderSettings("Archive", { automation: "new_only", noSubtitle: "inherit" });

  addOneTranslation("Archive", "Eraserhead");
  addOneTranscription("Archive", "Fargo");
  fs.writeFileSync(path.join(media, "Archive", "Alien.fr.srt"), "1\n00:00:01,000 --> 00:00:02,000\nBonjour\n");
  await delay(VIDEO_SETTLE_MS + 200);
  await scanAndEnqueue("poll");

  const jobs = db.listJobTaskStatuses().filter((job) => inFolders(["Archive"])(job.srt_path));
  assert.deepEqual(
    jobs.map((job) => path.basename(job.srt_path)),
    ["Eraserhead.srt"],
    "a new subtitle for an old movie is not automatic",
  );
  assert.deepEqual(
    transcriptionWork.store
      .list()
      .filter((item) => inFolders(["Archive"])(item.input))
      .map((item) => path.basename(item.input)),
    ["Fargo.mkv"],
  );
  assert.deepEqual(await leftAloneIn("Archive"), [
    ["Alien.mkv", "before_new_only"],
    ["Brazil.mkv", "before_new_only"],
    ["Casablanca.mkv", "before_new_only"],
    ["Dune.mkv", "before_new_only"],
    ["Eraserhead.mkv", null],
    ["Fargo.mkv", null],
  ]);
});

test("manual starts nothing and keeps its folder out of the hold count", async () => {
  scanOnly(["Hands off"]);
  await folderSettings("Hands off", { automation: "manual" });

  const result = await scanAndEnqueue("poll");

  assert.equal(result.newJobs, 0);
  assert.equal(jobCount("Hands off"), 0);
  assert.equal(transcriptionCount("Hands off"), 0);
  assert.deepEqual(heldFolders(), []);
  assert.deepEqual(await leftAloneIn("Hands off"), [
    ["Alien.mkv", "manual"],
    ["Brazil.mkv", "manual"],
    ["Casablanca.mkv", "manual"],
  ]);
});

test("a folder's no-subtitle choice overrides the global one, down to its subfolders", async () => {
  scanOnly(["Quiet", "Loud"], { scan_hold_limit: "50" });
  await folderSettings("Quiet", { noSubtitle: "ask" });

  await scanAndEnqueue("poll");

  assert.equal(transcriptionCount("Quiet"), 0);
  assert.equal(transcriptionCount("Loud"), 1);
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
