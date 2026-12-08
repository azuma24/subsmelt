import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-gone-sources-"));
const mediaDir = path.join(root, "media");
fs.mkdirSync(mediaDir);
process.env.MEDIA_DIR = mediaDir;
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
const config = await import("./config.js");
const db = await import("./db.js");
const { scanFolder, walkLibrary } = await import("./scanner.js");
const { saveFolderSettings } = await import("./folder-settings.js");
const { emptyFolderSettings } = await import("../shared/folder-settings.js");
const { queueFileTranslation } = await import("./file-translation.js");

for (const task of [...config.getTasks()]) config.deleteTask(task.id);
const chinese = Number(
  config.createTask({
    source_lang: config.AUTO_SOURCE_LANGUAGE,
    target_lang: "Traditional Chinese",
    output_pattern: "{{name}}.chi.srt",
    lang_code: "chi",
  }).lastInsertRowid,
);

function library(name: string, files: string[]): string {
  const dir = path.join(mediaDir, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(dir, file), "");
  return dir;
}

/** A job as the queue leaves it: a finished one has claimed its output. */
function job(dir: string, source: string, output: string, status: string): number {
  const id = Number(
    db.createJob({
      task_id: chinese,
      srt_path: path.join(dir, source),
      output_path: path.join(dir, output),
      video_path: null,
    }).lastInsertRowid,
  );
  if (status === "done" || status === "skipped") {
    db.updateJob(id, { status: "translating" });
    assert.equal(db.claimJobOutput(id, path.join(dir, output)), true);
  }
  db.updateJob(id, { status });
  // The scan judges only jobs unchanged since it read the disk; these were left long ago.
  db.default.prepare("UPDATE jobs SET updated_at = datetime('now', '-1 hour') WHERE id = ?").run(id);
  return id;
}

const jobsIn = (dir: string) =>
  db
    .getJobs()
    .filter((row) => path.dirname(row.srt_path) === dir)
    .map((row) => [path.basename(row.srt_path), path.basename(row.output_path), row.status])
    .sort();

async function tasksOf(dir: string, createJobs: boolean) {
  const result = await scanFolder(createJobs);
  const subtitles = result.files
    .filter((file) => (file.videoPath ?? file.subtitles[0]?.srtPath ?? "").startsWith(`${dir}${path.sep}`))
    .flatMap((file) => file.subtitles);
  return {
    result,
    tasks: Object.fromEntries(
      subtitles.map((sub) => [sub.srtName, sub.tasks.map((task) => [task.langCode, task.status, task.outputExists])]),
    ),
  };
}

test("a finished job whose source and output were deleted leaves, and the new source is translated", async () => {
  const dir = library("Retranscribed", ["Gourmet.mp4", "Gourmet.jpn.srt"]);
  const dead = job(dir, "Gourmet.kor.srt", "Gourmet.chi.srt", "done");

  // Refresh is a preview: it changes nothing, but it already tells the truth.
  const preview = await tasksOf(dir, false);
  assert.deepEqual(preview.tasks, { "Gourmet.jpn.srt": [["chi", "new", false]] });
  assert.ok(preview.result.missingJobPaths.includes(path.join(dir, "Gourmet.kor.srt")));
  assert.equal(db.getJob(dead)?.status, "done");

  const scanned = await tasksOf(dir, true);
  assert.deepEqual(scanned.tasks, { "Gourmet.jpn.srt": [["chi", "pending", false]] });
  assert.equal(db.getJob(dead), undefined);
  assert.deepEqual(jobsIn(dir), [["Gourmet.jpn.srt", "Gourmet.chi.srt", "pending"]]);
});

test("in a manual folder the dead job leaves too, and Translate on the new source works", async () => {
  const dir = library("Anchor", ["Talk.mp4", "Talk.jpn.srt"]);
  await saveFolderSettings({ ...emptyFolderSettings("Anchor"), automation: "manual" }, mediaDir);
  job(dir, "Talk.kor.srt", "Talk.chi.srt", "done");

  const scanned = await tasksOf(dir, true);
  assert.deepEqual(scanned.tasks, { "Talk.jpn.srt": [["chi", "new", false]] });
  assert.deepEqual(jobsIn(dir), []);

  assert.equal(queueFileTranslation(path.join(dir, "Talk.jpn.srt"), { taskId: chinese }).kind, "queued");
  assert.deepEqual(jobsIn(dir), [["Talk.jpn.srt", "Talk.chi.srt", "pending"]]);
});

test("a translation whose source was deleted stays on disk and counts as the new source's translation", async () => {
  const dir = library("Serenity", ["Clip.mp4", "Clip.jpn.srt", "Clip.chi.srt"]);
  const dead = job(dir, "Clip.kor.srt", "Clip.chi.srt", "done");

  const scanned = await tasksOf(dir, true);

  assert.deepEqual(scanned.tasks, { "Clip.jpn.srt": [["chi", "skipped", true]] });
  assert.equal(db.getJob(dead), undefined);
  assert.equal(fs.existsSync(path.join(dir, "Clip.chi.srt")), true);
  assert.deepEqual(jobsIn(dir), []);
});

test("failed jobs leave with their source; waiting, running and track-reading jobs stay", async () => {
  const dir = library("Statuses", ["Keep.mp4"]);
  const failed = job(dir, "Failed.kor.srt", "Failed.chi.srt", "error");
  const skipped = job(dir, "Skipped.kor.srt", "Skipped.chi.srt", "skipped");
  const waiting = job(dir, "Waiting.kor.srt", "Waiting.chi.srt", "pending");
  const running = job(dir, "Running.kor.srt", "Running.chi.srt", "translating");
  // A failed folder translation extracts its source from the video when it is retried.
  const track = job(dir, "Track.kor.srt", "Track.chi.srt", "error");
  db.default.prepare("UPDATE jobs SET source_track = 2 WHERE id = ?").run(track);

  await scanFolder(true);

  assert.deepEqual(
    [failed, skipped, waiting, running, track].map((id) => db.getJob(id)?.status),
    [undefined, undefined, "pending", "translating", "error"],
  );
  db.updateJob(running, { status: "done" });
});

test("an emptied folder is what an unmounted share looks like: its jobs stay", async () => {
  const dir = library("Unmounted", []);
  const below = path.join(dir, "Season 1");
  const kept = job(dir, "Show.kor.srt", "Show.chi.srt", "done");
  const keptBelow = job(below, "Episode.kor.srt", "Episode.chi.srt", "done");

  const { missingJobPaths } = await scanFolder(true);

  assert.equal(db.getJob(kept)?.status, "done");
  assert.equal(db.getJob(keptBelow)?.status, "done");
  assert.equal(
    missingJobPaths.some((file) => file.startsWith(dir)),
    false,
  );
});

test("a job in a folder that no longer exists is kept, and its row is hidden", async () => {
  const dir = library("Shows", ["Other.mp4"]);
  const season = path.join(dir, "Season 1");
  const kept = job(season, "Episode.kor.srt", "Episode.chi.srt", "done");

  const { missingJobPaths, removedJobs } = await scanFolder(true);

  assert.equal(db.getJob(kept)?.status, "done");
  assert.equal(removedJobs, 0);
  assert.ok(missingJobPaths.includes(path.join(season, "Episode.kor.srt")));
});

test("a top folder that is absent beside others is what a wrong disk looks like: its jobs stay", async () => {
  library("Movies", ["Film.mp4"]);
  const absent = path.join(mediaDir, "downloads");
  const done = job(absent, "Show.kor.srt", "Show.chi.srt", "done");
  const failed = job(path.join(absent, "Season 1"), "Episode.kor.srt", "Episode.chi.srt", "error");

  await scanFolder(true);

  assert.deepEqual([db.getJob(done)?.status, db.getJob(failed)?.status], ["done", "error"]);
});

test("a subtitle the disk could not answer for is not gone: its job stays and its row shows", async (t) => {
  const dir = library("Flaky", ["Keep.mp4"]);
  const source = path.join(dir, "Episode.kor.srt");
  const kept = job(dir, "Episode.kor.srt", "Episode.chi.srt", "done");
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, "stat", async (...args: Parameters<typeof stat>) => {
    if (args[0] === source) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    return stat(...args);
  });

  const { missingJobPaths } = await scanFolder(true);

  assert.equal(db.getJob(kept)?.status, "done");
  assert.equal(missingJobPaths.includes(source), false);
  t.mock.restoreAll();
  assert.equal((await scanFolder(true)).removedJobs, 1);
  assert.equal(db.getJob(kept), undefined);
});

test("in the YouTube folder and in an excluded folder no job is removed, whatever else the folder holds", async () => {
  const youtube = library("Playlists/Talks", ["Keep.mp4"]);
  const excluded = library("Archive", ["Keep.mp4"]);
  config.setSetting("youtube_download_dir", "Playlists");
  config.setSetting("scan_exclude_folders", JSON.stringify(["Archive"]));
  const download = job(youtube, "Gone.eng.srt", "Gone.chi.srt", "done");
  const archived = job(excluded, "Gone.kor.srt", "Gone.chi.srt", "done");

  try {
    const { missingJobPaths, removedJobs } = await scanFolder(true);

    assert.deepEqual([db.getJob(download)?.status, db.getJob(archived)?.status], ["done", "done"]);
    assert.equal(removedJobs, 0);
    assert.ok(missingJobPaths.includes(path.join(youtube, "Gone.eng.srt")));
  } finally {
    config.setSetting("youtube_download_dir", "");
    config.setSetting("scan_exclude_folders", "");
    db.deleteJob(download);
    db.deleteJob(archived);
  }
});

test("the scan says how many jobs it removed, and a preview how many it would", async () => {
  const dir = library("Counted", ["Keep.mp4"]);
  job(dir, "One.kor.srt", "One.chi.srt", "done");
  job(dir, "Two.kor.srt", "Two.chi.srt", "error");

  assert.equal((await scanFolder(false)).removedJobs, 2);
  assert.equal((await scanFolder(true)).removedJobs, 2);
  assert.equal((await scanFolder(true)).removedJobs, 0);
});

test("a scan that could not read every folder removes no job", async (t) => {
  const dir = library("Partial", ["Keep.mp4"]);
  const unreadable = library("Partial/Unreadable", []);
  const kept = job(unreadable, "Episode.kor.srt", "Episode.chi.srt", "done");
  const elsewhere = job(dir, "Gone.kor.srt", "Gone.chi.srt", "done");
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, "readdir", async (...args: Parameters<typeof readdir>) => {
    if (args[0] === unreadable) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return readdir(...args);
  });

  const result = await scanFolder(true);

  assert.equal(result.complete, false);
  assert.equal(db.getJob(kept)?.status, "done");
  assert.equal(db.getJob(elsewhere)?.status, "done");
  t.mock.restoreAll();
  await scanFolder(true);
  assert.equal(db.getJob(elsewhere), undefined);
});

test("a job changed after the scan read the disk is not judged by what the scan saw", async () => {
  const dir = library("Raced", ["Keep.mp4"]);
  const raced = job(dir, "Late.kor.srt", "Late.chi.srt", "done");

  const walk = await walkLibrary();
  // Job times are whole seconds: a change in the scan's own second reads as older than the scan.
  await delay(1100);
  fs.writeFileSync(path.join(dir, "Late.kor.srt"), "");
  db.updateJob(raced, { status: "done" });
  walk.commit();

  assert.equal(db.getJob(raced)?.status, "done");
});
