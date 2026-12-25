import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-media-dates-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = path.join(root, "media");

const { dateDownloadedMedia, dateDownloadedMediaAtBoot, dateMediaFile, uploadedAt } = await import("./media-dates.js");
const { YoutubeStore } = await import("./store.js");
const { noSpeechVideos, unfinishedVideos } = await import("../transcription-history.js");
const { logger } = await import("../logger.js");

const PL = "PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8";
const T0 = "2026-09-30T10:00:00.000Z";
const DIR = path.join(root, "media", "YouTube", "AI");
const WRITTEN = new Date("2026-12-01T09:00:00Z");

test("the upload time is the info JSON's timestamp, else noon UTC of its upload day", () => {
  assert.equal(
    uploadedAt({ timestamp: 1697380207, upload_date: "20231015" })?.toISOString(),
    "2023-10-15T14:30:07.000Z",
  );
  assert.equal(uploadedAt({ upload_date: "20231015" })?.toISOString(), "2023-10-15T12:00:00.000Z");
  assert.equal(uploadedAt({ upload_date: "2023-10-15" }), null);
  assert.equal(uploadedAt({}), null);
});

test("a file that cannot be dated reports it without throwing", async () => {
  assert.equal(await dateMediaFile(path.join(DIR, "gone.m4a"), new Date("2023-10-15T00:00:00Z")), false);
});

test("the startup pass dates downloaded media from its info JSON or the exact date, once, and nothing else", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  fs.mkdirSync(DIR, { recursive: true });
  const write = (name: string, content = "media") => {
    const file = path.join(DIR, name);
    fs.writeFileSync(file, content);
    fs.utimesSync(file, WRITTEN, WRITTEN);
    return file;
  };
  const withInfo = write("Talk [aaaaaaaaaaa].m4a");
  write("Talk [aaaaaaaaaaa].info.json", JSON.stringify({ id: "aaaaaaaaaaa", timestamp: 1697380207 }));
  const subtitle = write("Talk [aaaaaaaaaaa].en.srt", "1\n00:00:01,000 --> 00:00:02,000\nhi\n");
  const fromTable = write("Other [bbbbbbbbbbb].m4a");
  const undated = write("Unknown [ccccccccccc].m4a");
  const listed = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"].map((videoId, i) => ({
    videoId,
    title: videoId,
    channel: null,
    durationS: 60,
    publishedAt: "2023-10-01",
    position: i + 1,
    initial: { status: "queued" as const },
  }));
  store.applyListing(PL, listed, { complete: true, now: T0 });
  const media: Record<string, string> = {
    aaaaaaaaaaa: "Talk [aaaaaaaaaaa].m4a",
    bbbbbbbbbbb: "Other [bbbbbbbbbbb].m4a",
    ccccccccccc: "Unknown [ccccccccccc].m4a",
    ddddddddddd: "Deleted [ddddddddddd].m4a",
  };
  for (const [videoId, name] of Object.entries(media)) {
    store.setStatus(videoId, "downloading", { now: T0 });
    store.setStatus(videoId, "transcribing", { now: T0, mediaPath: `YouTube/AI/${name}` });
  }
  store.saveExactDate("bbbbbbbbbbb", "2024-02-29");

  assert.deepEqual(await dateDownloadedMedia(store), { dated: 2, alreadyDated: 0, missing: 1, unknown: 1, failed: 0 });
  assert.equal(fs.statSync(withInfo).mtime.toISOString(), "2023-10-15T14:30:07.000Z");
  assert.equal(fs.statSync(fromTable).mtime.toISOString(), "2024-02-29T12:00:00.000Z");
  assert.equal(fs.statSync(undated).mtime.toISOString(), WRITTEN.toISOString());
  assert.equal(fs.statSync(subtitle).mtime.toISOString(), WRITTEN.toISOString());

  assert.deepEqual(await dateDownloadedMedia(store), { dated: 0, alreadyDated: 2, missing: 0, unknown: 0, failed: 0 });
  const nextDay = new Date(Date.now() + 25 * 3_600_000);
  assert.deepEqual(await dateDownloadedMedia(store, { now: nextDay }), {
    dated: 0,
    alreadyDated: 2,
    missing: 1,
    unknown: 1,
    failed: 0,
  });
});

function downloaded(store: InstanceType<typeof YoutubeStore>, videoId: string, name: string, now = T0) {
  store.applyListing(
    PL,
    [
      {
        videoId,
        title: videoId,
        channel: null,
        durationS: 60,
        publishedAt: "2023-10-01",
        position: 1,
        initial: { status: "queued" },
      },
    ],
    { complete: false, now: T0 },
  );
  store.setStatus(videoId, "downloading", { now });
  store.setStatus(videoId, "transcribing", { now, mediaPath: `YouTube/AI/${name}` });
}

test("a download scans skip keeps its marks when the startup pass dates it", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, "Music only [eeeeeeeeeee].m4a");
  fs.writeFileSync(file, "media");
  fs.writeFileSync(path.join(DIR, "Music only [eeeeeeeeeee].info.json"), JSON.stringify({ timestamp: 1697380207 }));
  downloaded(store, "eeeeeeeeeee", "Music only [eeeeeeeeeee].m4a");
  noSpeechVideos.mark(file);
  unfinishedVideos.mark(file);

  assert.equal((await dateDownloadedMedia(store)).dated, 1);
  assert.equal(fs.statSync(file).mtime.toISOString(), "2023-10-15T14:30:07.000Z");
  assert.deepEqual([noSpeechVideos.has(file), unfinishedVideos.has(file)], [true, true]);
});

test("the startup pass leaves a symlink at a media path and the file it points to alone", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  fs.mkdirSync(DIR, { recursive: true });
  const outside = path.join(root, "elsewhere.m4a");
  fs.writeFileSync(outside, "not SubSmelt's");
  fs.utimesSync(outside, WRITTEN, WRITTEN);
  fs.symlinkSync(outside, path.join(DIR, "Linked [fffffffffff].m4a"));
  fs.writeFileSync(path.join(DIR, "Linked [fffffffffff].info.json"), JSON.stringify({ upload_date: "20231015" }));
  downloaded(store, "fffffffffff", "Linked [fffffffffff].m4a");

  assert.deepEqual(await dateDownloadedMedia(store), { dated: 0, alreadyDated: 0, missing: 1, unknown: 0, failed: 0 });
  assert.equal(fs.statSync(outside).mtime.toISOString(), WRITTEN.toISOString());
});

/** Replaces an fs.promises function for one test. */
function patch<K extends "lstat" | "readFile" | "utimes">(
  t: { after: (fn: () => void) => void },
  name: K,
  wrap: (real: (typeof fs.promises)[K]) => (typeof fs.promises)[K],
) {
  const real = fs.promises[name];
  fs.promises[name] = wrap(real.bind(fs.promises) as (typeof fs.promises)[K]);
  t.after(() => {
    fs.promises[name] = real;
  });
}

function downloadedWithInfo(store: InstanceType<typeof YoutubeStore>, videoId: string, now = T0) {
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, `Talk [${videoId}].m4a`);
  fs.writeFileSync(file, "media");
  fs.utimesSync(file, WRITTEN, WRITTEN);
  fs.writeFileSync(path.join(DIR, `Talk [${videoId}].info.json`), JSON.stringify({ timestamp: 1697380207 }));
  downloaded(store, videoId, `Talk [${videoId}].m4a`, now);
  return file;
}

test("a later start reads no info JSON for a file it dated, and reads it again once the file's time changed", async (t) => {
  const store = new YoutubeStore(new Database(":memory:"));
  const file = downloadedWithInfo(store, "ggggggggggg");
  assert.equal((await dateDownloadedMedia(store)).dated, 1);

  const reads: string[] = [];
  patch(
    t,
    "readFile",
    (real) =>
      ((file: string, ...rest: unknown[]) => {
        if (String(file).endsWith(".info.json")) reads.push(String(file));
        return (real as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
      }) as typeof fs.promises.readFile,
  );
  assert.deepEqual(await dateDownloadedMedia(store), { dated: 0, alreadyDated: 1, missing: 0, unknown: 0, failed: 0 });
  assert.deepEqual(reads, []);

  fs.utimesSync(file, WRITTEN, WRITTEN);
  assert.equal((await dateDownloadedMedia(store)).dated, 1);
  assert.equal(reads.length, 1);
  assert.equal(fs.statSync(file).mtime.toISOString(), "2023-10-15T14:30:07.000Z");
});

const HUNG = "hung";
const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<typeof HUNG>((resolve) => setTimeout(() => resolve(HUNG), ms))]);

test("the workers wait for the startup pass no longer than the limit when the media folder hangs", async (t) => {
  const store = new YoutubeStore(new Database(":memory:"));
  downloadedWithInfo(store, "hhhhhhhhhhh");
  patch(t, "lstat", () => (() => new Promise(() => undefined)) as unknown as typeof fs.promises.lstat);

  const started = Date.now();
  assert.equal(await within(dateDownloadedMediaAtBoot(store, 100), 2000), false);
  assert.ok(Date.now() - started < 1000, "the wait ends at the limit");
});

test("a startup pass that outlasts the wait changes no file once work has started, and the next start dates them", async (t) => {
  const store = new YoutubeStore(new Database(":memory:"));
  const files = ["iiiiiiiiiii", "jjjjjjjjjjj", "kkkkkkkkkkk", "lllllllllll"].map((id) => downloadedWithInfo(store, id));
  const slow = (real: typeof fs.promises.lstat) =>
    (async (...args: Parameters<typeof fs.promises.lstat>) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return real(...args);
    }) as typeof fs.promises.lstat;
  patch(t, "lstat", slow);
  const dated = (file: string) => fs.statSync(file).mtime.toISOString() === "2023-10-15T14:30:07.000Z";

  assert.equal(await dateDownloadedMediaAtBoot(store, 50), false);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(files.filter(dated), [], "an upload or intake reading a file sees the time it started with");

  assert.equal(await dateDownloadedMediaAtBoot(store, 5000), true);
  assert.deepEqual(files.filter(dated), files);
});

const slowed = <K extends "lstat" | "utimes">(ms: number) =>
  ((real: (...args: unknown[]) => Promise<unknown>) =>
    async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return real(...args);
    }) as unknown as (real: (typeof fs.promises)[K]) => (typeof fs.promises)[K];

test("a file being dated when the wait ends is dated before the workers start, and not changed after", async (t) => {
  const store = new YoutubeStore(new Database(":memory:"));
  const file = downloadedWithInfo(store, "mmmmmmmmmmm");
  patch(t, "utimes", slowed<"utimes">(300));

  assert.equal(await dateDownloadedMediaAtBoot(store, 50), false);
  const atStart = fs.statSync(file).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(
    fs.statSync(file).mtimeMs,
    atStart,
    "an upload or intake reading the file sees the time it started with",
  );
  assert.equal(fs.statSync(file).mtime.toISOString(), "2023-10-15T14:30:07.000Z");
});

test("a file whose dating never returns holds the workers back only a bounded while, and says an upload may fail once", async (t) => {
  const store = new YoutubeStore(new Database(":memory:"));
  downloadedWithInfo(store, "ooooooooooo");
  patch(t, "utimes", () => (() => new Promise(() => undefined)) as unknown as typeof fs.promises.utimes);
  const warnings: string[] = [];
  t.mock.method(logger, "warn", (_category: string, message: string) => warnings.push(message));

  const started = Date.now();
  assert.equal(await within(dateDownloadedMediaAtBoot(store, 50, 100), 2000), false);
  assert.ok(Date.now() - started < 1000, "the workers start once the bounded wait for the file ends");
  assert.ok(
    warnings.some((w) => w.includes("Talk [ooooooooooo].m4a") && w.includes("fail once")),
    `the late file is named in the log: ${JSON.stringify(warnings)}`,
  );
});

test("missing files cost later starts nothing, and the newest downloads are dated first", async (t) => {
  const store = new YoutubeStore(new Database(":memory:"));
  for (const n of [0, 1, 2, 3, 4, 5, 6, 7]) downloaded(store, `gone${n}aaaaaa`, `Gone ${n}.m4a`);
  const file = downloadedWithInfo(store, "nnnnnnnnnnn", "2026-10-01T10:00:00.000Z");
  const stats: string[] = [];
  patch(t, "lstat", (real) =>
    slowed<"lstat">(20)(((p: string) => {
      stats.push(path.basename(String(p)));
      return real(p);
    }) as typeof fs.promises.lstat),
  );

  assert.equal(await dateDownloadedMediaAtBoot(store, 100), false);
  assert.equal(fs.statSync(file).mtime.toISOString(), "2023-10-15T14:30:07.000Z", "dated at the first start");
  let starts = 1;
  while (!(await dateDownloadedMediaAtBoot(store, 100)) && starts < 10) starts += 1;
  assert.ok(starts < 4, `a start finished in time after ${starts} starts`);
  stats.length = 0;
  assert.equal(await dateDownloadedMediaAtBoot(store, 100), true);
  assert.deepEqual(stats, ["Talk [nnnnnnnnnnn].m4a"]);
});
