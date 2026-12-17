import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-batch-source-"));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
fs.mkdirSync(media, { recursive: true });
fs.mkdirSync(process.env.CONFIG_DIR);

const hasFfmpeg = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);

test("two jobs reading the same track share one extraction", { skip: !hasFfmpeg }, async () => {
  const { VIDEO_SETTLE_MS, checkDestination, probeVideo } = await import("../embedded-subtitles.js");
  const { extractJobSource } = await import("./batch-source.js");
  const input = path.join(root, "track.srt");
  fs.writeFileSync(input, "1\n00:00:01,000 --> 00:00:03,000\nInside the video\n\n");
  const video = path.join(media, "Serenity.mkv");
  execFileSync("ffmpeg", [
    "-nostdin",
    "-v",
    "error",
    ...["-f", "lavfi", "-i", "color=s=16x16:r=1:d=4", "-i", input],
    ...["-map", "0:v", "-c:v", "ffv1", "-map", "1:s", "-metadata:s:s:0", "language=eng", "-c:s", "copy"],
    video,
  ]);
  await wait(VIDEO_SETTLE_MS + 50);
  const [track] = (await probeVideo(video, { requireClean: true })).tracks;
  assert.ok(track?.format);
  const srtPath = checkDestination(video, track, track.format);
  const job = (id: number) =>
    ({ id, video_path: video, srt_path: srtPath, source_track: track.index }) as Parameters<typeof extractJobSource>[0];

  const results = await Promise.allSettled([
    extractJobSource(job(1), new AbortController().signal),
    extractJobSource(job(2), new AbortController().signal),
  ]);

  assert.deepEqual(
    results.map((result) => result.status),
    ["fulfilled", "fulfilled"],
  );
  assert.match(fs.readFileSync(srtPath, "utf8"), /Inside the video/);
});
