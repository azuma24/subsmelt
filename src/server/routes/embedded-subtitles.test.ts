import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import { makePictureVideo, makeVideo, requireFfmpeg, srtOf, until } from "../embedded/video.fixtures.js";
import type { EmbeddedSubtitleList, EmbeddedTrackPreview, ExtractionPreview } from "../../shared/embedded-subtitles.js";

const root = mkdtempSync(path.join(os.tmpdir(), "subsmelt-embedded-"));
const mediaDir = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = mediaDir;
mkdirSync(mediaDir);
const { registerEmbeddedSubtitleRoutes } = await import("./embedded-subtitles.js");
const { scanFolder } = await import("../scanner.js");
const { cuesOf, parseSubtitle } = await import("../translator/convert.js");
const { setSettings } = await import("../config.js");
const { default: db, getJobs } = await import("../db.js");
const extractions = await import("../embedded/queue.js");
const queue = await import("../queue.js");

const app = express();
app.use(express.json());
registerEmbeddedSubtitleRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/library`;
after(async () => {
  queue.requestStop();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  rmSync(root, { recursive: true, force: true });
});

const at = (...name: string[]) => path.join(mediaDir, ...name);
const list = (videoPath: string, query = {}) =>
  fetch(`${origin}/embedded-subtitles?${new URLSearchParams({ videoPath, ...query })}`);
const post = (route: string, body: unknown) =>
  fetch(`${origin}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const extract = (videoPath: string, indexes: number[], revision: string) =>
  post("/embedded-subtitles", { videoPath, indexes, revision });
const idle = () => until(() => extractions.extractionStatus() === null);

async function tracksFor(videoPath: string, query = {}): Promise<EmbeddedSubtitleList> {
  const response = await list(videoPath, query);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

const cueText = (file: string) =>
  cuesOf(parseSubtitle(readFileSync(file, "utf8"), path.extname(file).slice(1).toLowerCase())).map(
    (cue) => cue.data?.text,
  );
const filesOf = (stem: string, dir = mediaDir) =>
  readdirSync(dir)
    .filter((name) => name.startsWith(stem) && !/\.(mkv|mp4)$/i.test(name))
    .sort();

test("rejects non-video paths, escaped symlinks and invalid stream indices", async () => {
  const outside = path.join(root, "Outside.mkv");
  const escaped = at("Escaped.mkv");
  const localSrt = at("Not video.srt");
  writeFileSync(outside, "");
  writeFileSync(localSrt, srtOf(["subtitle"]));
  symlinkSync(outside, escaped);
  for (const file of [outside, escaped, localSrt, "https://example.test/movie.mp4"]) {
    assert.equal((await list(file)).status, 400, file);
    assert.equal((await extract(file, [0], "old")).status, 400, file);
    assert.equal((await post("/extractions", { videos: [file], choice: "all" })).status, 400, file);
  }
  assert.equal((await extract(at("Any.mkv"), [-1], "old")).status, 400);
  assert.equal((await extract(at("Any.mkv"), [], "old")).status, 400);
  assert.equal((await post("/extractions", { folder: "../..", scope: "folder", choice: "all" })).status, 400);
  rmSync(localSrt);
});

test("extracts several tracks in one pass and leaves the video as it was", requireFfmpeg, async () => {
  const video = at("Movie.MKV");
  makeVideo(video, [
    { lines: ["<i>Full dialogue</i>"], language: "eng", title: "Full dialogue", flags: "default" },
    { lines: ["Signs only"], language: "eng", title: "Signs", flags: "forced" },
    { lines: ["Director here"], language: "eng", title: "Commentary" },
    { lines: ["Styled"], language: "jpn", codec: "ass" },
  ]);
  const before = createHash("sha256").update(readFileSync(video)).digest("hex");
  const { revision, tracks, writable } = await tracksFor(video);
  assert.equal(writable, true);
  assert.deepEqual(
    tracks.map(({ index, kind, resolvedLanguage, fileName, fileState }) => [
      index,
      kind,
      resolvedLanguage,
      fileName,
      fileState,
    ]),
    [
      [1, "full", "en", "Movie.eng.srt", "free"],
      [2, "forced", "en", "Movie.eng.forced.srt", "free"],
      [3, "commentary", "en", "Movie.eng.commentary.srt", "free"],
      [4, "full", "ja", "Movie.jpn.ass", "free"],
    ],
  );
  assert.equal((await extract(video, [99], revision)).status, 400);
  assert.equal((await extract(video, [1], "previous-version")).status, 412);

  const queued = await extract(video, [1, 2, 3, 4], revision);
  assert.equal(queued.status, 202);
  assert.deepEqual(await queued.json(), { queued: 4 });
  await idle();
  assert.deepEqual(filesOf("Movie"), [
    "Movie.eng.commentary.srt",
    "Movie.eng.forced.srt",
    "Movie.eng.srt",
    "Movie.jpn.ass",
  ]);
  assert.deepEqual(cueText(at("Movie.eng.srt")), ["<i>Full dialogue</i>"]);
  assert.deepEqual(cueText(at("Movie.eng.forced.srt")), ["Signs only"]);
  assert.match(readFileSync(at("Movie.jpn.ass"), "utf8"), /\[V4\+ Styles\]/);
  assert.equal(createHash("sha256").update(readFileSync(video)).digest("hex"), before);
  assert.ok((await tracksFor(video)).tracks.every((track) => track.fileState === "extracted"));
  assert.equal((await extract(video, [1], revision)).status, 409);

  const scan = await scanFolder(false);
  const row = scan.files.find((file) => file.videoPath === video);
  const tasksOf = (name: string) => row?.subtitles.find((subtitle) => subtitle.srtName === name)?.tasks.length;
  assert.equal(tasksOf("Movie.eng.commentary.srt"), 0, "commentary is never translated on its own");
  assert.equal(tasksOf("Movie.eng.forced.srt"), 0);
  assert.ok(!readdirSync(mediaDir).some((file) => file.startsWith(".subsmelt-import-")));
  assert.deepEqual(readdirSync(path.join(root, "data", "embedded-extraction")), [], "no work files stay behind");
});

test("converts MP4 timed text and refuses a case-variant sidecar conflict", requireFfmpeg, async () => {
  const text = path.join(root, "Timed text.srt");
  const video = at("Timed text.mp4");
  const original = at("Timed text.SRT");
  writeFileSync(text, srtOf(["<i>Timed text</i>"]));
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-i", text, "-map", "0:s", "-c:s", "mov_text", video]);
  const { revision, tracks } = await tracksFor(video);
  assert.equal(tracks[0]?.codec, "mov_text");
  assert.equal(tracks[0]?.language, null);
  writeFileSync(original, srtOf(["Keep this caption"]));
  assert.equal((await tracksFor(video)).tracks[0].fileState, "taken");
  assert.equal((await extract(video, [tracks[0].index], revision)).status, 409);
  assert.deepEqual(cueText(original), ["Keep this caption"]);
  rmSync(original);
  assert.equal((await extract(video, [tracks[0].index], revision)).status, 202);
  await idle();
  assert.deepEqual(cueText(at("Timed text.srt")), ["<i>Timed text</i>"]);
});

test("an image track is listed and refused with the reason", requireFfmpeg, async () => {
  const video = at("Bitmap.mkv");
  makePictureVideo(video);
  const { tracks, revision } = await tracksFor(video);
  assert.deepEqual(
    tracks.map(({ codec, isBitmap, format, fileName }) => ({ codec, isBitmap, format, fileName })),
    [{ codec: "hdmv_pgs_subtitle", isBitmap: true, format: null, fileName: null }],
  );
  const refused = await extract(video, [tracks[0].index], revision);
  assert.equal(refused.status, 422);
  assert.deepEqual(await refused.json(), { error: "Image-based subtitle — OCR required, extraction skipped." });
  assert.deepEqual(filesOf("Bitmap"), []);
});

test("names with quotes, shell characters and other scripts are only names", requireFfmpeg, async () => {
  for (const name of [`It's "$(touch pwned)"; 100% & more`, "-dash %03d", "電影 – Серенити é"]) {
    const video = at(`${name}.mkv`);
    makeVideo(video, [{ lines: ["Ünïcode 字幕 текст"], language: "eng" }]);
    const { revision, tracks } = await tracksFor(video);
    assert.equal((await extract(video, [tracks[0].index], revision)).status, 202);
    await idle();
    assert.deepEqual(cueText(at(`${name}.eng.srt`)), ["Ünïcode 字幕 текст"], name);
  }
  assert.equal(existsSync(at("pwned")), false);
  assert.equal(existsSync("pwned"), false);
});

test("with the SRT copy on, the styled original is kept beside it", requireFfmpeg, async () => {
  setSettings({ embedded_srt_copy: "1" });
  try {
    const video = at("Styled.mkv");
    makeVideo(video, [{ lines: ["Styled line"], language: "eng", codec: "ass" }]);
    const { revision } = await tracksFor(video);
    const dryRun = await previewOf({ videos: [video], choice: "all" });
    assert.deepEqual(dryRun.extract, { videos: 1, files: 2 });
    assert.deepEqual(dryRun.examples[0].files, ["Styled.eng.ass", "Styled.eng.srt"]);
    await extract(video, [1], revision);
    await idle();
    assert.deepEqual(filesOf("Styled"), ["Styled.eng.ass", "Styled.eng.srt"]);
    assert.deepEqual(cueText(at("Styled.eng.srt")), ["Styled line"]);
  } finally {
    setSettings({ embedded_srt_copy: "0" });
  }
});

test("a share without hard links still gets whole files and never an overwrite", requireFfmpeg, async (t) => {
  const video = at("Share.mkv");
  makeVideo(video, [{ lines: ["Over the network"], language: "eng" }]);
  const { revision } = await tracksFor(video);
  t.mock.method(fs.promises, "link", async () => {
    throw Object.assign(new Error("ENOTSUP: operation not supported on socket, link"), { code: "ENOTSUP" });
  });
  await extract(video, [1], revision);
  await idle();
  assert.deepEqual(cueText(at("Share.eng.srt")), ["Over the network"]);
  const { claimFileName } = await import("../shared-files.js");
  const staged = path.join(root, "staged.srt");
  writeFileSync(staged, "new");
  await assert.rejects(claimFileName(staged, at("Share.eng.srt")), { code: "EEXIST" });
  assert.deepEqual(cueText(at("Share.eng.srt")), ["Over the network"]);
});

test("a preview shows lines and writes nothing", requireFfmpeg, async () => {
  const video = at("Preview.mkv");
  makeVideo(video, [{ lines: ["First", "Second"], language: "eng", codec: "ass" }]);
  const query = new URLSearchParams({ videoPath: video, index: "1" });
  const preview = (await (await fetch(`${origin}/embedded-subtitles/preview?${query}`)).json()) as EmbeddedTrackPreview;
  assert.deepEqual(
    preview.lines.map((line) => line.text),
    ["First", "Second"],
  );
  assert.deepEqual(filesOf("Preview"), []);
});

test("a track can be extracted and translated in one step", requireFfmpeg, async () => {
  const video = at("One step.mkv");
  makeVideo(video, [{ lines: ["Hello"], language: "eng" }]);
  const { revision } = await tracksFor(video);
  const target = { langCode: "ja", targetLang: "Japanese" };
  const response = await post("/embedded-subtitles/translate", { videoPath: video, revision, index: 1, ...target });
  assert.equal(response.status, 200);
  const { jobId } = (await response.json()) as { jobId: number };
  const job = getJobs().find((entry) => entry.id === jobId);
  assert.deepEqual([job?.srt_path, job?.source_track, job?.video_path], [at("One step.eng.srt"), 1, video]);
  await until(() => existsSync(at("One step.eng.srt")));
  queue.requestStop();
  await until(() => !queue.isQueueRunning());
});

test("a damaged video is reported once and its failed extraction stays on record", requireFfmpeg, async () => {
  const broken = at("Broken.mkv");
  writeFileSync(broken, "not a video");
  assert.equal((await list(broken)).status, 422);

  const video = at("Cut short.mkv");
  makeVideo(video, [{ lines: ["Never readable"], language: "eng" }]);
  const { revision } = await tracksFor(video);
  // FFmpeg that always fails, standing for a file damaged past its header.
  process.env.SUBSMELT_FFMPEG = "false";
  try {
    await extract(video, [1], revision);
    await idle();
  } finally {
    delete process.env.SUBSMELT_FFMPEG;
  }
  const after = await tracksFor(video);
  assert.equal(after.extraction?.state, "error");
  assert.match(after.extraction?.error ?? "", /could not be extracted/);
  assert.deepEqual([...extractions.failedTracks(video, revision)], [1]);
  assert.deepEqual(filesOf("Cut short"), []);

  await extract(video, [1], revision);
  await idle();
  assert.equal((await tracksFor(video)).extraction, null, "a retry that works clears it");
  assert.deepEqual(filesOf("Cut short"), ["Cut short.eng.srt"]);
});

test("a missing FFmpeg is named, with what to do", requireFfmpeg, async () => {
  const video = at("No tool.mkv");
  makeVideo(video, [{ lines: ["Hello"], language: "eng" }]);
  process.env.SUBSMELT_FFPROBE = path.join(root, "no-such-ffprobe");
  try {
    const response = await list(video);
    assert.equal(response.status, 503);
    assert.match(((await response.json()) as { error: string }).error, /SUBSMELT_FFPROBE/);
  } finally {
    delete process.env.SUBSMELT_FFPROBE;
  }
  assert.equal((await list(video)).status, 200, "a missing tool is not remembered as a damaged video");
});

test("cancelling stops a running extraction and the ones behind it", requireFfmpeg, async () => {
  const dir = at("Cancel");
  mkdirSync(dir);
  const videos = ["A", "B", "C", "D"].map((name) => path.join(dir, `${name}.mkv`));
  for (const video of videos) makeVideo(video, [{ lines: ["Hello"], language: "eng" }]);
  const slow = path.join(root, "slow-ffmpeg");
  writeFileSync(slow, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(slow, 0o755);
  process.env.SUBSMELT_FFMPEG = slow;
  try {
    const started = await post("/extractions", { folder: "Cancel", scope: "folder", choice: "all" });
    assert.deepEqual(await started.json(), { videos: 4, files: 4 });
    await until(() => extractions.extractionStatus()?.running.length === 2);
    assert.equal(extractions.extractionStatus()?.total, 4, "two run, two wait");
    assert.deepEqual(await (await post("/extractions/cancel", {})).json(), { cancelled: 4 });
    await idle();
  } finally {
    delete process.env.SUBSMELT_FFMPEG;
  }
  assert.deepEqual(
    readdirSync(dir).filter((name) => !name.endsWith(".mkv")),
    [],
  );
});

test("an extraction a restart interrupted starts over", requireFfmpeg, async () => {
  const video = at("Restart.mkv");
  makeVideo(video, [{ lines: ["After the restart"], language: "eng" }]);
  const { revision } = await tracksFor(video);
  extractions.requestExtraction(video, revision, [1]);
  db.prepare("UPDATE embedded_extractions SET state = 'running' WHERE video_path = ?").run(video);
  const leftover = path.join(root, "data", "embedded-extraction", "crashed");
  mkdirSync(leftover, { recursive: true });
  await extractions.resumeExtractionsOnBoot();
  await idle();
  assert.deepEqual(cueText(at("Restart.eng.srt")), ["After the restart"]);
  assert.equal(existsSync(leftover), false);
});

const previewOf = async (body: object) =>
  (await (await post("/extractions/preview", body)).json()) as ExtractionPreview;

test("a bulk preview sorts every video by what would happen, and writes nothing", requireFfmpeg, async () => {
  const dir = at("Bulk");
  mkdirSync(path.join(dir, "Locked"), { recursive: true });
  const inDir = (name: string) => path.join(dir, name);
  makeVideo(inDir("Two.mkv"), [
    { lines: ["Hello"], language: "eng" },
    { lines: ["Bonjour"], language: "fra" },
    { lines: ["Sign"], language: "eng", flags: "forced" },
  ]);
  makeVideo(inDir("Saved.mkv"), [{ lines: ["Hello"], language: "eng" }]);
  writeFileSync(inDir("Saved.eng.srt"), srtOf(["Mine"]));
  makePictureVideo(inDir("Pictures.mkv"));
  makeVideo(inDir("Silent.mkv"), []);
  writeFileSync(inDir("Broken.mkv"), "not a video");
  makeVideo(path.join(dir, "Locked", "Locked.mkv"), [{ lines: ["Hello"], language: "eng" }]);
  chmodSync(path.join(dir, "Locked"), 0o555);
  const before = readdirSync(dir);
  const folder = { folder: "Bulk", scope: "subfolders" };
  try {
    const all = await previewOf({ ...folder, choice: "all" });
    assert.deepEqual(all, {
      videos: 6,
      extract: { videos: 1, files: 3 },
      alreadySaved: 1,
      pictureOnly: 1,
      noTrack: 1,
      unreadable: 1,
      notWritable: 1,
      examples: [{ video: "Two.mkv", files: ["Two.eng.srt", "Two.fra.srt", "Two.eng.forced.srt"] }],
    });
    setSettings({ embedded_languages: "fra" });
    assert.deepEqual((await previewOf({ ...folder, choice: "languages" })).examples, [
      { video: "Two.mkv", files: ["Two.fra.srt"] },
    ]);
    const one = await previewOf({ videos: [inDir("Two.mkv")], choice: "all" });
    assert.deepEqual([one.videos, one.extract.files], [1, 3]);
    assert.deepEqual(readdirSync(dir), before);

    const { revision } = await tracksFor(path.join(dir, "Locked", "Locked.mkv"));
    const locked = await extract(path.join(dir, "Locked", "Locked.mkv"), [1], revision);
    assert.equal(locked.status, 403);
    assert.match(((await locked.json()) as { error: string }).error, /Make the folder writable/);
  } finally {
    setSettings({ embedded_languages: "" });
    chmodSync(path.join(dir, "Locked"), 0o755);
  }
  assert.equal((await post("/extractions", { ...folder, choice: "all" })).status, 202);
  await idle();
  assert.deepEqual(cueText(inDir("Saved.eng.srt")), ["Mine"], "a subtitle already there is never replaced");
  assert.deepEqual(filesOf("Two", dir), ["Two.eng.forced.srt", "Two.eng.srt", "Two.fra.srt"]);
});

test("Rescan reads a video again that looks unchanged", requireFfmpeg, async () => {
  const video = at("Rescan.mkv");
  makeVideo(video, [{ lines: ["Hello"], language: "eng" }]);
  await tracksFor(video);
  db.prepare("UPDATE embedded_probes SET tracks = '[]' WHERE path = ?").run(video);
  assert.equal((await tracksFor(video)).tracks.length, 0, "answered from the cache");
  assert.equal((await tracksFor(video, { fresh: "1" })).tracks.length, 1);
});
