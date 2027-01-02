import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  promises as fsPromises,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { setTimeout as wait } from "node:timers/promises";

const root = mkdtempSync(path.join(os.tmpdir(), "subsmelt-intake-"));
const media = path.join(root, "media");
const folder = path.join(media, "Opted in");
mkdirSync(folder, { recursive: true });
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;

const { setSettings, createTask, deleteTask, getTasks, updateTask } = await import("./config.js");
const { scanStartsQueue } = await import("./library-scan.js");
scanStartsQueue.enabled = false;
const { scanFolder } = await import("./scanner.js");
const { scanAndEnqueue } = await import("./library-scan.js");
const { getJobs } = await import("./db.js");
const { saveFolderSettings } = await import("./folder-settings.js");
const { emptyFolderSettings } = await import("../shared/folder-settings.js");
type NoSubtitle = import("../shared/folder-settings.js").NoSubtitleChoice;

function sourceRule(folder: string, language: string, noSubtitle: NoSubtitle, otherLanguages = false) {
  return saveFolderSettings(
    { ...emptyFolderSettings(folder), source: { kind: "language", language, otherLanguages }, noSubtitle },
    media,
  );
}
const { assertSubtitleIntakeStillMissing } = await import("./subtitle-intake.js");
const { excludeAllBut } = await import("./scanner/scan-only-harness.js");
const { enqueueTranscripts, missingTranscripts } = await import("./transcription/scheduled.js");
type WorkRunner = import("./transcription/work.js").WorkRunner;
after(() => rmSync(root, { recursive: true, force: true }));

const video = (name: string) => path.join(folder, `${name}.mkv`);
const srt = (text: string) => `1\n00:00:01,000 --> 00:00:03,000\n${text}\n\n`;
const options = { intake: "preview" as const, transcriptionAvailable: true };
const requireFfmpeg = {
  skip: !["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0),
};
const runFfmpeg = (args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args]);
const trackInput = path.join(root, "input.srt");
writeFileSync(trackInput, srt("Full dialogue"));
const makeVideo = (file: string, tracks: { language?: string; forced?: boolean; cues?: number }[]) => {
  const args = ["-f", "lavfi", "-i", "color=s=16x16:r=1:d=4"];
  tracks.forEach(() => {
    args.push("-i", trackInput);
  });
  args.push("-map", "0:v", "-c:v", "ffv1");
  tracks.forEach(({ language, forced, cues }, index) => {
    args.push("-map", `${index + 1}:s`);
    if (language) args.push(`-metadata:s:s:${index}`, `language=${language}`);
    if (forced) args.push(`-disposition:s:${index}`, "forced");
    if (cues) args.push(`-metadata:s:s:${index}`, `NUMBER_OF_FRAMES=${cues}`);
  });
  args.push("-c:s", "copy", file);
  runFfmpeg(args);
};

test(
  "shared intake prioritizes sources, leaves uncertain cases for review and invalidates a stale plan",
  requireFfmpeg,
  async (t) => {
    setSettings({ transcription_enabled: "0" });
    await sourceRule("Opted in", "en", "transcribe_and_translate");
    await sourceRule("Opted in/French", "fra", "ask");
    updateTask(1, { enabled: 0 });
    createTask({
      source_lang: "Automatic",
      target_lang: "Japanese",
      lang_code: "jpn",
      output_pattern: "{{name}}.{{lang_code}}.srt",
      enabled: 1,
    });
    makeVideo(video("Embedded"), [{ language: "eng" }, { language: "eng", forced: true }]);
    makeVideo(video("Two tracks"), [{ language: "eng" }, { language: "eng" }]);
    makeVideo(video("Forced"), [{ language: "eng", forced: true }]);
    makeVideo(video("Wrong language"), [{ language: "fra" }]);
    makeVideo(video("Unlabelled"), [{}]);
    makeVideo(video("Absent"), []);
    makeVideo(video("Invalid sidecar"), []);
    writeFileSync(video("Unreadable"), "partial data");
    writeFileSync(video("Prefer sidecar"), "does not need FFprobe");
    writeFileSync(path.join(folder, "Prefer sidecar.eng.srt"), srt("Local full dialogue"));
    writeFileSync(path.join(folder, "Prefer sidecar.eng.forced.srt"), srt("Signs"));
    writeFileSync(path.join(folder, "Invalid sidecar.eng.srt"), "invalid");
    mkdirSync(path.join(folder, "French"));
    renameSync(video("Wrong language"), path.join(folder, "French", "French title.mkv"));
    makeVideo(video("Wrong language"), [{ language: "fra" }]);
    const legacy = path.join(media, "Legacy.mkv");
    writeFileSync(legacy, "outside the configured folders");

    let snapshot = await scanFolder(false, options);
    assert.equal(snapshot.files.find((file) => file.videoPath === video("Absent"))?.intake?.action, "settling");
    await wait(2_050);
    snapshot = await scanFolder(false, options);
    const row = (name: string) => snapshot.files.find((file) => file.videoName === `${name}.mkv`);
    assert.equal(row("Embedded")?.intake?.action, "embedded");
    assert.deepEqual([row("Two tracks")?.intake?.action, row("Two tracks")?.intake?.track], ["embedded", 1]);
    assert.equal(row("Forced")?.intake?.action, "forced_only");
    assert.equal(row("Wrong language")?.intake?.action, "language_mismatch");
    assert.equal(row("Unlabelled")?.intake?.action, "ambiguous");
    assert.equal(row("Invalid sidecar")?.intake?.action, "invalid_sidecar");
    assert.equal(row("Unreadable")?.intake?.action, "probe_failed");
    assert.equal(row("Prefer sidecar")?.intake?.action, "sidecar");
    assert.equal(row("Prefer sidecar")?.subtitles.find((s) => s.srtName.endsWith("forced.srt"))?.tasks.length, 0);
    assert.equal(row("French title")?.intake?.action, "embedded");
    assert.equal(row("Legacy")?.intake, undefined);
    assert.equal(row("Absent")?.intake?.action, "transcribe_and_translate");
    const revision = row("Absent")?.intake?.revision;
    assert.ok(revision);
    assert.equal(existsSync(path.join(folder, "Embedded.eng.srt")), false);

    const unavailable = path.join(media, "Unavailable share");
    mkdirSync(unavailable);
    const readdir = fsPromises.readdir;
    const unreadable = t.mock.method(fsPromises, "readdir", async (...args: Parameters<typeof readdir>) => {
      if (args[0] === unavailable) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return readdir(...args);
    });
    const partial = await scanFolder(false, options);
    assert.equal(partial.complete, false);
    assert.equal(partial.files.find((file) => file.videoPath === video("Absent"))?.intake?.action, "asr_unavailable");
    unreadable.mock.restore();
    rmSync(unavailable, { recursive: true });

    const inputs: { input: string }[] = [];
    const claimed = new Set<string>();
    const runner = {
      start() {},
      store: {
        enqueue: (items: typeof inputs) => inputs.push(...items),
        list: () => [...claimed].map((input) => ({ input, kind: "file", status: "queued" })),
      },
    } as unknown as WorkRunner;
    const unsettled = { silent: () => false, requireSettled: false };
    enqueueTranscripts(await missingTranscripts(snapshot.files, () => "transcribe", unsettled), runner);
    assert.deepEqual(
      inputs.map((input) => input.input),
      [legacy],
    );
    claimed.add(legacy);
    enqueueTranscripts(await missingTranscripts(snapshot.files, () => "transcribe_and_translate", unsettled), runner);
    assert.equal(inputs.length, 1, "scheduled scans leave queued work alone");

    await assertSubtitleIntakeStillMissing(video("Absent"), revision);
    writeFileSync(path.join(folder, "Absent.eng.srt"), srt("Arrived after preview"));
    await assert.rejects(assertSubtitleIntakeStillMissing(video("Absent"), revision), /subtitle appeared/i);

    const [watched, full] = await Promise.all([scanAndEnqueue("poll"), scanAndEnqueue()]);
    assert.equal(watched.files.find((file) => file.videoPath === video("Embedded"))?.intake?.action, "imported");
    assert.equal(full.files.find((file) => file.videoPath === video("Embedded"))?.intake?.action, "sidecar");
    assert.equal(watched.newJobs, 5);
    assert.equal(full.newJobs, 0);

    makeVideo(video("Replacement"), [{ language: "eng" }]);
    renameSync(video("Replacement"), video("Absent"));
    await assert.rejects(assertSubtitleIntakeStillMissing(video("Absent"), revision), /video changed/i);
  },
);

test(
  "a rule that allows other languages uses the best other subtitle when its own is missing",
  requireFfmpeg,
  async () => {
    const dir = path.join(media, "Fallback");
    const strict = path.join(dir, "Strict");
    mkdirSync(strict, { recursive: true });
    setSettings({ scan_exclude_folders: JSON.stringify(excludeAllBut(media, ["Fallback"])) });
    await sourceRule("Fallback", "en", "ask", true);
    await sourceRule("Fallback/Strict", "en", "ask");
    deleteTask(getTasks().find((task) => task.lang_code === "jpn")?.id ?? -1);
    createTask({
      source_lang: "Automatic",
      target_lang: "Traditional Chinese",
      lang_code: "chi",
      output_pattern: "{{name}}.{{lang_code}}.srt",
      enabled: 1,
    });
    const cues = (count: number) =>
      Array.from({ length: count }, (_, i) => `${i + 1}\n00:00:0${i},100 --> 00:00:0${i},900\nLine ${i + 1}\n`).join(
        "\n",
      );
    const sidecars: Record<string, number> = {
      "Both.eng.srt": 1,
      "Both.ja.srt": 3,
      "Plain.ja.srt": 1,
      "Plain.es.sdh.srt": 3,
      "Complete.ja.srt": 1,
      "Complete.ko.srt": 2,
      "Mainland.zh-CN.srt": 3,
      "Mainland.ja.srt": 1,
      "Forced.ja.forced.srt": 2,
      "Strict/Strict.ja.srt": 2,
    };
    for (const [name, count] of Object.entries(sidecars)) writeFileSync(path.join(dir, name), cues(count));
    for (const name of ["Both", "Plain", "Complete", "Mainland", "Forced"])
      makeVideo(path.join(dir, `${name}.mkv`), []);
    makeVideo(path.join(strict, "Strict.mkv"), []);
    makeVideo(path.join(dir, "Tracks.mkv"), [
      { language: "fra", cues: 50 },
      { language: "kor", cues: 400 },
    ]);
    makeVideo(path.join(dir, "Taipei.mkv"), [
      { language: "chi", cues: 900 },
      { language: "jpn", cues: 300 },
    ]);
    makeVideo(path.join(dir, "Untagged.mkv"), [{}]);
    await wait(2_050);

    const preview = await scanFolder(false, options);
    const decision = (name: string) => {
      const { action, file, track, fallbackLanguage } =
        preview.files.find((row) => row.videoName === `${name}.mkv`)?.intake ?? {};
      return { action, file, track, fallbackLanguage };
    };
    assert.deepEqual(decision("Both"), {
      action: "sidecar",
      file: "Both.eng.srt",
      track: undefined,
      fallbackLanguage: undefined,
    });
    assert.deepEqual(decision("Plain"), {
      action: "sidecar",
      file: "Plain.ja.srt",
      track: undefined,
      fallbackLanguage: "ja",
    });
    assert.deepEqual(decision("Complete"), {
      action: "sidecar",
      file: "Complete.ko.srt",
      track: undefined,
      fallbackLanguage: "ko",
    });
    assert.deepEqual(decision("Mainland"), {
      action: "sidecar",
      file: "Mainland.zh-CN.srt",
      track: undefined,
      fallbackLanguage: "zh-Hans",
    });
    assert.deepEqual(decision("Tracks"), { action: "embedded", file: undefined, track: 2, fallbackLanguage: "ko" });
    assert.deepEqual(decision("Taipei"), { action: "embedded", file: undefined, track: 2, fallbackLanguage: "ja" });
    assert.deepEqual(decision("Untagged"), { action: "embedded", file: undefined, track: 1, fallbackLanguage: "und" });
    assert.equal(decision("Forced").action, "forced_only");
    assert.equal(decision("Strict").action, "language_mismatch");

    await scanFolder(true, { intake: "run", transcriptionAvailable: false });
    const jobs = getJobs()
      .filter((job) => job.srt_path.startsWith(`${dir}${path.sep}`))
      .map((job) => [path.relative(dir, job.srt_path), path.basename(job.output_path)])
      .sort();
    assert.deepEqual(jobs, [
      ["Both.eng.srt", "Both.chi.srt"],
      ["Complete.ko.srt", "Complete.chi.srt"],
      ["Mainland.zh-CN.srt", "Mainland.chi.srt"],
      ["Plain.ja.srt", "Plain.chi.srt"],
      ["Taipei.jpn.srt", "Taipei.chi.srt"],
      ["Tracks.kor.srt", "Tracks.chi.srt"],
      ["Untagged.srt", "Untagged.chi.srt"],
    ]);
  },
);

test(
  "the other-language fallback skips a subtitle already in one of the folder's extra languages",
  requireFfmpeg,
  async () => {
    const dir = path.join(media, "Fallback extra");
    mkdirSync(dir, { recursive: true });
    setSettings({ scan_exclude_folders: JSON.stringify(excludeAllBut(media, ["Fallback extra"])) });
    const korean = createTask({
      source_lang: "Automatic",
      target_lang: "Korean",
      lang_code: "kor",
      output_pattern: "{{name}}.{{lang_code}}.srt",
      enabled: 0,
    }).lastInsertRowid;
    await saveFolderSettings(
      {
        ...emptyFolderSettings("Fallback extra"),
        source: { kind: "language", language: "en", otherLanguages: true },
        noSubtitle: "ask",
        extraTaskIds: [korean],
      },
      media,
    );
    const cues = (count: number) =>
      Array.from({ length: count }, (_, i) => `${i + 1}\n00:00:0${i},100 --> 00:00:0${i},900\nLine ${i + 1}\n`).join(
        "\n",
      );
    writeFileSync(path.join(dir, "Seoul.ko.srt"), cues(3));
    writeFileSync(path.join(dir, "Seoul.ja.srt"), cues(1));
    makeVideo(path.join(dir, "Seoul.mkv"), []);
    await wait(2_050);

    const preview = await scanFolder(false, options);

    const { file, fallbackLanguage } = preview.files.find((row) => row.videoName === "Seoul.mkv")?.intake ?? {};
    assert.deepEqual({ file, fallbackLanguage }, { file: "Seoul.ja.srt", fallbackLanguage: "ja" });
  },
);

test(
  "an imported track gets the SRT copy the settings ask for, and one that cannot be saved is no source",
  requireFfmpeg,
  async () => {
    const dir = path.join(media, "Imports");
    mkdirSync(dir, { recursive: true });
    setSettings({
      scan_exclude_folders: JSON.stringify(excludeAllBut(media, ["Imports"])),
      embedded_srt_copy: "1",
    });
    await sourceRule("Imports", "en", "ask");
    const input = path.join(root, "broken.srt");
    writeFileSync(input, `${srt("Full dialogue")}2\n00:00:03,500 --> 00:00:03,500\nNo time at all\n\n`);
    const add = (name: string, source: string, codec: string) =>
      runFfmpeg([
        ...["-f", "lavfi", "-i", "color=s=16x16:r=1:d=4", "-i", source, "-map", "0:v", "-map", "1:s"],
        ...["-c:v", "ffv1", "-c:s", codec, "-metadata:s:s:0", "language=eng", path.join(dir, name)],
      ]);
    add("Styled.mkv", trackInput, "ass");
    add("Broken.mkv", input, "copy");
    await wait(2_050);

    const scan = await scanFolder(true, { intake: "run", transcriptionAvailable: false });

    const action = (name: string) => scan.files.find((row) => row.videoName === name)?.intake?.action;
    assert.deepEqual([action("Styled.mkv"), action("Broken.mkv")], ["imported", "import_failed"]);
    assert.deepEqual(readdirSync(dir).sort(), ["Broken.mkv", "Styled.eng.ass", "Styled.eng.srt", "Styled.mkv"]);
    const sources = getJobs().filter((job) => job.srt_path.startsWith(`${dir}${path.sep}`));
    assert.deepEqual(
      sources.map((job) => path.basename(job.srt_path)),
      ["Styled.eng.ass"],
    );
  },
);
