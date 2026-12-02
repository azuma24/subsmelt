import { before, test } from "node:test";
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
const { scanAndEnqueue } = await import("./library-scan.js");
const { transcriptionWork } = await import("./transcription/work.js");
const { VIDEO_SETTLE_MS } = await import("./embedded-subtitles.js");

transcriptionWork.start = () => {};

/** A video with no subtitle: one transcription. */
function addBare(folder: string, name: string) {
  const dir = path.join(media, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.mkv`), "video");
}

function scanOnly(folders: string[], settings: Record<string, string> = {}) {
  config.setSettings({
    scan_mode: "selected",
    scan_folders: JSON.stringify(folders),
    auto_translate: "1",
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
  addBare("Copying", "Settled");
  // Transcription waits for each video to stop changing.
  await delay(VIDEO_SETTLE_MS + 200);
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
