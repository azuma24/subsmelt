import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import { makeVideo, requireFfmpeg, until } from "./video.fixtures.js";

const root = mkdtempSync(path.join(os.tmpdir(), "subsmelt-extraction-queue-"));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
mkdirSync(media);

const { createTask, getAllSettings, setSettings } = await import("../config.js");
const { resolveConnectionPool } = await import("../connections.js");
const { acquireConnectionLock } = await import("../connection-lock.js");
const { createJob, default: db, getJob } = await import("../db.js");
const { isQueueRunning, processQueue, requestJobCancel } = await import("../queue.js");
const { extractionOf, extractionStatus, failedTracks, requestExtraction, startExtractions } = await import(
  "./queue.js"
);
const { savedTracks } = await import("./save.js");
const { probeTracks } = await import("./tracks.js");

after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  for (const name of readdirSync(media)) rmSync(path.join(media, name));
  for (const table of ["embedded_extractions", "extracted_subtitles"]) db.exec(`DELETE FROM ${table}`);
  delete process.env.SUBSMELT_FFMPEG;
});

const video = path.join(media, "Serenity.mkv");
const english = { lines: ["Hello"], language: "eng" };
const french = { lines: ["Bonjour"], language: "fre" };
const files = () => readdirSync(media).filter((name) => !name.endsWith(".mkv"));
const idle = () => until(() => extractionStatus() === null);
const running = () => until(() => extractionStatus()?.running.length === 1);

/** FFmpeg that holds until the gate file appears, then does `then`. */
function gatedFfmpeg(then: string): () => void {
  const gate = path.join(root, "gate");
  const script = path.join(root, "gated-ffmpeg");
  rmSync(gate, { force: true });
  writeFileSync(script, `#!/bin/sh\nwhile [ ! -e '${gate}' ]; do sleep 0.02; done\n${then}\n`);
  chmodSync(script, 0o755);
  process.env.SUBSMELT_FFMPEG = script;
  return () => writeFileSync(gate, "");
}

test(
  "a request for a video replaced while it was being read is carried out on the new one",
  requireFfmpeg,
  async () => {
    makeVideo(video, [english, french]);
    const old = await probeTracks(video);
    const open = gatedFfmpeg('exec ffmpeg "$@"');
    requestExtraction(video, old.revision, [1]);
    startExtractions();
    await running();

    makeVideo(video, [french, english], 6);
    const fresh = await probeTracks(video);
    requestExtraction(video, fresh.revision, [1]);
    open();
    await idle();
    assert.deepEqual(files(), ["Serenity.fra.srt"]);
    assert.deepEqual([...failedTracks(video, fresh.revision)], [], "the old version's failure is not the new one's");
    assert.equal(extractionOf(video), null);
  },
);

test("tracks asked for during a run that fails still get their own run", requireFfmpeg, async () => {
  makeVideo(video, [english, french]);
  const { revision } = await probeTracks(video);
  // Whatever maps stream 1 fails; stream 2 works.
  const open = gatedFfmpeg('case " $* " in *" 0:1 "*) exit 1;; esac\nexec ffmpeg "$@"');
  requestExtraction(video, revision, [1]);
  startExtractions();
  await running();
  requestExtraction(video, revision, [2]);
  open();
  await idle();
  assert.deepEqual(files(), ["Serenity.fra.srt"], "one bad track does not take the other with it");
  assert.deepEqual([...failedTracks(video, revision)], [1]);

  rmSync(path.join(media, "Serenity.fra.srt"));
  requestExtraction(video, revision, [2]);
  startExtractions();
  await idle();
  assert.deepEqual(files(), ["Serenity.fra.srt"]);
  assert.deepEqual([...failedTracks(video, revision)], [1], "a failed track is remembered after another one worked");
});

test("a track of a replaced video does not count as saved from it", requireFfmpeg, async () => {
  makeVideo(video, [english]);
  const old = await probeTracks(video);
  requestExtraction(video, old.revision, [1]);
  startExtractions();
  await idle();
  assert.deepEqual([...savedTracks(video, old.revision)], [[1, "Serenity.eng.srt"]]);
  makeVideo(video, [french], 6);
  assert.deepEqual([...savedTracks(video, (await probeTracks(video)).revision)], []);
});

test(
  "a job leaves the LLM connection free while its track is read, and can be cancelled then",
  requireFfmpeg,
  async () => {
    makeVideo(video, [english]);
    setSettings({ llm_endpoint: "http://127.0.0.1:9/v1", model: "test" });
    const task = createTask({
      source_lang: "Automatic",
      target_lang: "Japanese",
      lang_code: "ja",
      output_pattern: "{{name}}.{{lang_code}}.srt",
      enabled: 1,
    });
    const jobId = Number(
      createJob({
        task_id: Number(task.lastInsertRowid),
        srt_path: path.join(media, "Serenity.eng.srt"),
        output_path: path.join(media, "Serenity.ja.srt"),
        video_path: video,
        source_track: 1,
      }).lastInsertRowid,
    );
    await new Promise((resolve) => setTimeout(resolve, 2_050));
    const open = gatedFfmpeg("exit 1");
    const run = processQueue([jobId]);
    await until(() => getJob(jobId)?.status === "translating");
    const reads = path.join(root, "data", "embedded-extraction");
    await until(() => existsSync(reads) && readdirSync(reads).length === 1);

    const [connection] = resolveConnectionPool(getAllSettings()).pool;
    const asked = Date.now();
    (await acquireConnectionLock(connection, 1_000))();
    assert.ok(Date.now() - asked < 500, "nothing holds the connection");

    assert.equal(requestJobCancel(jobId), true);
    await run;
    open();
    // The read goes on for other jobs of the same track; let it end before the test's folder goes.
    await until(() => readdirSync(reads).length === 0);
    assert.equal(isQueueRunning(), false);
    assert.deepEqual([getJob(jobId)?.status, getJob(jobId)?.error], ["error", "Cancelled by user"]);
  },
);
