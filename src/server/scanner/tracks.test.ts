import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import { makePictureVideo, makeVideo, requireFfmpeg, srtOf, until } from "../embedded/video.fixtures.js";

const root = mkdtempSync(path.join(os.tmpdir(), "subsmelt-scan-tracks-"));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
mkdirSync(media);

const { createTask, setSettings, updateTask } = await import("../config.js");
const { default: db, getJobs } = await import("../db.js");
const { extractionStatus } = await import("../embedded/queue.js");
const { probeCounts } = await import("../embedded/tracks.js");
const { scanAndEnqueue, previewLibraryScan, scanStartsQueue } = await import("../library-scan.js");
const { missingTranscripts } = await import("../transcription/scheduled.js");
const { scanFolder } = await import("../scanner.js");

scanStartsQueue.enabled = false;
updateTask(1, { enabled: 0 });
createTask({
  source_lang: "Automatic",
  target_lang: "Traditional Chinese",
  lang_code: "chi",
  output_pattern: "{{name}}.{{lang_code}}.srt",
  enabled: 1,
});
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  for (const name of readdirSync(media)) rmSync(path.join(media, name), { recursive: true });
  for (const table of ["jobs", "embedded_probes", "embedded_extractions", "extracted_subtitles"])
    db.exec(`DELETE FROM ${table}`);
  setSettings({ embedded_subtitles: "1", embedded_scan_extract: "0", embedded_languages: "" });
});

const at = (name: string) => path.join(media, name);
const subtitles = () =>
  readdirSync(media)
    .filter((name) => !name.endsWith(".mkv"))
    .sort();
const jobs = () =>
  getJobs().map((job) => [path.basename(job.srt_path), path.basename(job.output_path), job.source_track]);
const traditional = { lines: ["我們說這個體會很難，對嗎？", "聽說電車會來"], language: "chi" };
const simplified = { lines: ["我们说这个体会很难，对吗？", "听说电车会来"], language: "chi" };
async function scan() {
  const result = await scanAndEnqueue();
  await until(() => extractionStatus() === null);
  return result;
}

test(
  "a target-language track is extracted instead of translating the subtitle beside the video",
  requireFfmpeg,
  async () => {
    makeVideo(at("Serenity.mkv"), [
      { lines: ["Hello"], language: "eng" },
      { ...traditional, title: "繁體中文" },
    ]);
    writeFileSync(at("Serenity.eng.srt"), srtOf(["Hello"]));
    const first = await scan();
    assert.equal(first.newJobs, 0);
    assert.deepEqual(first.files[0].tracks, { extract: ["Serenity.chi.srt"], source: null });
    assert.deepEqual(subtitles(), ["Serenity.chi.srt", "Serenity.eng.srt"]);
    assert.deepEqual(jobs(), []);

    const second = await scan();
    assert.equal(second.newJobs, 0);
    assert.equal(second.files[0].tracks, undefined);
  },
);

test("Chinese tagged only 'chi' is told apart by its text", requireFfmpeg, async () => {
  makeVideo(at("Traditional.mkv"), [traditional]);
  makeVideo(at("Simplified.mkv"), [simplified]);
  for (const name of ["Traditional", "Simplified"]) writeFileSync(at(`${name}.eng.srt`), srtOf(["Hello"]));
  await scan();
  assert.deepEqual(subtitles(), ["Simplified.eng.srt", "Traditional.chi.srt", "Traditional.eng.srt"]);
  assert.deepEqual(jobs(), [["Simplified.eng.srt", "Simplified.chi.srt", null]]);
});

test("a target-language track that is only SDH, and styled, still settles the language", requireFfmpeg, async () => {
  makeVideo(at("Serenity.mkv"), [{ ...traditional, title: "繁體中文 SDH", codec: "ass" }]);
  writeFileSync(at("Serenity.eng.srt"), srtOf(["Hello"]));
  await scan();
  assert.deepEqual(subtitles(), ["Serenity.chi.sdh.ass", "Serenity.eng.srt"]);
  await scan();
  assert.deepEqual(jobs(), [], "the next scan does not translate into a language that is there");
});

test("a target-language subtitle beside the video comes before everything else", requireFfmpeg, async () => {
  makeVideo(at("Serenity.mkv"), [{ lines: ["Hello"], language: "eng" }]);
  writeFileSync(at("Serenity.eng.srt"), srtOf(["Hello"]));
  writeFileSync(at("Serenity.zh-Hant.ass"), "[Events]\n");
  await scan();
  assert.deepEqual(jobs(), []);
});

test("commentary, forced and signs tracks neither settle a language nor become a source", requireFfmpeg, async () => {
  makeVideo(at("Serenity.mkv"), [
    { ...traditional, title: "繁體中文 評論" },
    { ...traditional, title: "繁體中文", flags: "forced" },
  ]);
  writeFileSync(at("Serenity.eng.srt"), srtOf(["Hello"]));
  await scan();
  assert.deepEqual(jobs(), [["Serenity.eng.srt", "Serenity.chi.srt", null]]);
  assert.deepEqual(subtitles(), ["Serenity.eng.srt"]);
});

test("a dialogue track is translated where Whisper would have run", requireFfmpeg, async () => {
  makeVideo(at("Serenity.mkv"), [
    { lines: ["Commentary"], language: "eng", title: "Commentary", flags: "default" },
    { lines: ["Hello", "there"], language: "eng" },
  ]);
  makePictureVideo(at("Pictures.mkv"));
  makeVideo(at("Silent.mkv"), []);
  const run = { intake: "run", transcriptionAvailable: true } as const;
  const { saveFolderSettings } = await import("../folder-settings.js");
  const { emptyFolderSettings } = await import("../../shared/folder-settings.js");
  await saveFolderSettings({ ...emptyFolderSettings(""), noSubtitle: "transcribe_and_translate" }, media);
  try {
    const result = await scanFolder(true, run);
    assert.equal(result.newJobs, 1);
    assert.deepEqual(jobs(), [["Serenity.eng.srt", "Serenity.chi.srt", 2]]);
    const transcribed = async (files: typeof result.files) =>
      (await missingTranscripts(files, () => "transcribe", { requireSettled: false })).map(({ input }) =>
        path.basename(input),
      );
    assert.deepEqual(await transcribed(result.files), ["Pictures.mkv", "Silent.mkv"]);

    const again = await scanFolder(true, run);
    assert.equal(again.newJobs, 0, "the waiting job is not queued twice");
    assert.ok(!(await transcribed(again.files)).includes("Serenity.mkv"));

    db.exec("UPDATE jobs SET status = 'error'");
    const failed = await scanFolder(true, run);
    assert.equal(failed.newJobs, 0);
    assert.ok((await transcribed(failed.files)).includes("Serenity.mkv"), "a track that failed leaves Whisper to it");
  } finally {
    await saveFolderSettings(emptyFolderSettings(""), media);
  }
});

test("a video whose target language was extracted is finished: no source, no Whisper", requireFfmpeg, async () => {
  makeVideo(at("Serenity.mkv"), [{ ...traditional, title: "繁體中文" }]);
  const run = { intake: "run", transcriptionAvailable: true } as const;
  const { saveFolderSettings } = await import("../folder-settings.js");
  const { emptyFolderSettings } = await import("../../shared/folder-settings.js");
  await saveFolderSettings({ ...emptyFolderSettings(""), noSubtitle: "transcribe_and_translate" }, media);
  try {
    await scanFolder(true, run);
    const { startExtractions } = await import("../embedded/queue.js");
    startExtractions();
    await until(() => extractionStatus() === null);
    assert.deepEqual(subtitles(), ["Serenity.chi.srt"]);
    const next = await scanFolder(true, run);
    assert.deepEqual(await missingTranscripts(next.files, () => "transcribe", { requireSettled: false }), []);
    assert.deepEqual(jobs(), []);
  } finally {
    await saveFolderSettings(emptyFolderSettings(""), media);
  }
});

test("a preview opens no video and writes nothing, and says what it has not looked at", requireFfmpeg, async () => {
  makeVideo(at("Serenity.mkv"), [traditional]);
  writeFileSync(at("Serenity.eng.srt"), srtOf(["Hello"]));
  const before = { ...probeCounts };
  const preview = await previewLibraryScan();
  assert.equal(preview.uncheckedVideos, 1);
  assert.equal(probeCounts.read, before.read);
  assert.deepEqual(subtitles(), ["Serenity.eng.srt"]);
  assert.equal(db.prepare("SELECT COUNT(*) FROM embedded_extractions").pluck().get(), 0);
});

test("videos with nothing to do are not opened, and a known one is not opened again", requireFfmpeg, async () => {
  makeVideo(at("Alone.mkv"), [{ lines: ["Hello"], language: "eng" }]);
  makeVideo(at("Serenity.mkv"), [{ lines: ["Hello"], language: "eng" }]);
  writeFileSync(at("Serenity.fra.srt"), srtOf(["Bonjour"]));
  const start = probeCounts.read;
  await scan();
  assert.equal(probeCounts.read - start, 1, "only the video a translation would start for");
  db.exec("DELETE FROM jobs");
  await scan();
  assert.equal(probeCounts.read - start, 1);
  makeVideo(at("Serenity.mkv"), [traditional]);
  db.exec("DELETE FROM jobs");
  await scan();
  assert.equal(probeCounts.read - start, 2, "a replaced video is read again");
  assert.ok(existsSync(at("Serenity.chi.srt")));
});

test("extraction during scans takes the listed languages and the track to translate from", requireFfmpeg, async () => {
  setSettings({ embedded_scan_extract: "1", embedded_languages: "jpn" });
  makeVideo(at("Serenity.mkv"), [
    { lines: ["Hello", "there", "you"], language: "eng" },
    { lines: ["こんにちは"], language: "jpn" },
    { lines: ["Bonjour"], language: "fra" },
  ]);
  await scan();
  assert.deepEqual(jobs(), [["Serenity.jpn.srt", "Serenity.chi.srt", 2]]);
});

test("with embedded subtitles off, a scan opens nothing", requireFfmpeg, async () => {
  setSettings({ embedded_subtitles: "0", embedded_scan_extract: "1" });
  makeVideo(at("Serenity.mkv"), [traditional]);
  writeFileSync(at("Serenity.eng.srt"), srtOf(["Hello"]));
  const start = probeCounts.read;
  await scan();
  assert.equal(probeCounts.read, start);
  assert.deepEqual(jobs(), [["Serenity.eng.srt", "Serenity.chi.srt", null]]);
});

test(
  "a track that failed is left alone until the video changes, and the subtitle is translated",
  requireFfmpeg,
  async () => {
    makeVideo(at("Serenity.mkv"), [{ ...traditional, title: "繁體中文" }]);
    writeFileSync(at("Serenity.eng.srt"), srtOf(["Hello"]));
    process.env.SUBSMELT_FFMPEG = "false";
    try {
      assert.equal((await scan()).newJobs, 0);
      const next = await scan();
      assert.equal(next.newJobs, 1);
      assert.equal(next.files[0].tracks, undefined);
    } finally {
      delete process.env.SUBSMELT_FFMPEG;
    }
  },
);

test("a forced subtitle beside the video does not hide the dialogue track inside it", requireFfmpeg, async () => {
  makeVideo(at("Serenity.mkv"), [{ lines: ["Hello"], language: "eng" }]);
  writeFileSync(at("Serenity.eng.forced.srt"), srtOf(["Sign"]));
  setSettings({ embedded_scan_extract: "1" });
  await scan();
  assert.deepEqual(jobs(), [["Serenity.eng.srt", "Serenity.chi.srt", 1]]);
});

test("a folder SubSmelt cannot write to is not read", requireFfmpeg, async (t) => {
  if (process.getuid?.() === 0) return t.skip("root can write anywhere");
  const folder = at("Read only");
  mkdirSync(folder);
  makeVideo(path.join(folder, "Serenity.mkv"), [{ lines: ["Hello"], language: "eng" }]);
  setSettings({ embedded_scan_extract: "1", embedded_languages: "eng" });
  chmodSync(folder, 0o555);
  const read = probeCounts.read;
  try {
    await scan();
  } finally {
    chmodSync(folder, 0o755);
  }
  assert.equal(probeCounts.read, read);
  assert.deepEqual(jobs(), []);
});
