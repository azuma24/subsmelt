import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-watcher-"));
const media = path.join(root, "media");
fs.mkdirSync(media);
process.env.MEDIA_DIR = media;
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
const config = await import("./config.js");
const db = await import("./db.js");
const { getWatcherStatus, setWatcherEnabled } = await import("./watcher.js");
const { scanAndEnqueue, scanStartsQueue } = await import("./library-scan.js");
scanStartsQueue.enabled = false;

function addMedia(name: string, directory = media): string {
  fs.writeFileSync(path.join(directory, `${name}.mkv`), "video");
  const subtitle = path.join(directory, `${name}.srt`);
  fs.writeFileSync(subtitle, "1\n00:00:00,000 --> 00:00:03,000\nText\n");
  return subtitle;
}

const hasJob = (subtitle: string) => db.getJobs().some((job) => job.srt_path === subtitle);

test("pausing an in-flight poll prevents new jobs and preserves a concurrent manual scan", async (t) => {
  config.setSettings({ auto_scan_interval: "1", transcription_enabled: "0" });
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => {
    setWatcherEnabled(false);
    t.mock.timers.reset();
  });

  let markEntered!: () => void;
  let resumeRead!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    resumeRead = resolve;
  });
  const read = fs.promises.readdir;
  let reads = 0;
  let subtitle: string | undefined;
  t.mock.method(fs.promises, "readdir", async (...args: Parameters<typeof read>) => {
    if (args[0] === media) {
      reads++;
      if (reads === 1) {
        markEntered();
        await blocked;
      } else if (subtitle) {
        assert.equal(hasJob(subtitle), false);
      }
    }
    return read(...args);
  });

  setWatcherEnabled(true);
  t.mock.timers.tick(60_000);
  await entered;
  const manual = scanAndEnqueue();
  setWatcherEnabled(false);
  assert.equal(getWatcherStatus().running, false);
  subtitle = addMedia("After pause");
  resumeRead();

  assert.equal((await manual).newJobs, 1);
  assert.equal(reads, 2);
  assert.ok(hasJob(subtitle));
});

test("starting a watcher with no interval set polls every 30 minutes", (t) => {
  config.setSettings({ auto_scan_interval: "0", watcher_paused: "1" });
  t.after(() => setWatcherEnabled(false));

  const log = t.mock.method(console, "log", () => {});
  const { running, pollIntervalMinutes } = setWatcherEnabled(true);
  assert.deepEqual({ running, pollIntervalMinutes }, { running: true, pollIntervalMinutes: 30 });
  assert.equal(config.getSetting("auto_scan_interval"), "30");
  const explained = log.mock.calls.filter((call) => /file change events were removed/i.test(String(call.arguments[0])));
  assert.equal(explained.length, 1);
});
