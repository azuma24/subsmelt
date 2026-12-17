import "../scratch-state.fixtures.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { probeMediaSeconds } from "./audio-tracks.js";
import { transcribeTimeoutSeconds } from "./request.js";

const hasFfmpeg = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);

function ffmpeg(...args: string[]): void {
  const result = spawnSync("ffmpeg", ["-v", "error", "-y", ...args]);
  assert.equal(result.status, 0, String(result.stderr));
}

test("a three-hour file gets a request timeout longer than it plays", { skip: !hasFfmpeg }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-media-timeout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const minute = path.join(dir, "minute.ogg");
  const movie = path.join(dir, "Movie.mka");
  ffmpeg("-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "60", "-c:a", "libopus", "-b:a", "6k", minute);
  ffmpeg("-stream_loop", "179", "-i", minute, "-c", "copy", movie);

  const seconds = await probeMediaSeconds(movie);
  assert.ok(seconds !== undefined && Math.abs(seconds - 3 * 3600) < 5, `probed ${seconds}`);
  assert.ok(transcribeTimeoutSeconds(seconds) > 3 * 3600);
  assert.equal(transcribeTimeoutSeconds(await probeMediaSeconds(minute)), 1800);
});

test("a file ffprobe cannot read keeps the 30-minute timeout", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-media-timeout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "Not media.mkv");
  fs.writeFileSync(file, "video");
  assert.equal(transcribeTimeoutSeconds(await probeMediaSeconds(file)), 1800);
});
