import test from "node:test";
import assert from "node:assert/strict";
import { inContainerFilesystem } from "./mounts.js";

// /proc/self/mountinfo as the NAS container has it: /media itself is the image's own folder, and
// two host folders are bound below it. A space in a mount point is written \040.
const MOUNTINFO = [
  "1361 1199 0:330 / / rw,relatime master:417 - overlay overlay rw,lowerdir=/x,upperdir=/y,workdir=/z",
  "1362 1361 0:333 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
  "1380 1361 253:1 /Media\\040Data/Media/downloads /media/downloads rw,relatime - ext4 /dev/mapper/cachedev1 rw",
  "1381 1361 253:1 /Media\\040Data/Media/downloads/YouTube\\040Playlist\\040Downloads /media/YouTube\\040Playlist\\040Downloads rw,relatime - ext4 /dev/mapper/cachedev1 rw",
  "",
].join("\n");

test("a download folder on a host folder bound at it or above it is not in the container", () => {
  assert.equal(inContainerFilesystem("/media/YouTube Playlist Downloads/AI", MOUNTINFO), false);
  assert.equal(inContainerFilesystem("/media/YouTube Playlist Downloads", MOUNTINFO), false);
  assert.equal(inContainerFilesystem("/media/downloads/YouTube/AI", MOUNTINFO), false);
});

test("a download folder with no mount at it or above it is in the container", () => {
  assert.equal(inContainerFilesystem("/media/YouTube/AI", MOUNTINFO), true);
  assert.equal(inContainerFilesystem("/media/YouTube Playlist", MOUNTINFO), true);
});

test("the media folder mounted as a whole covers every download folder in it", () => {
  const whole = `${MOUNTINFO}1390 1361 253:1 /Media /media rw,relatime - ext4 /dev/mapper/cachedev1 rw\n`;
  assert.equal(inContainerFilesystem("/media/YouTube/AI", whole), false);
});

test("the container's root mount does not count: it is the container's own filesystem", () => {
  assert.equal(inContainerFilesystem("/media/YouTube/AI", MOUNTINFO), true);
});

test("without a mount table (not Linux) nothing is reported", () => {
  assert.equal(inContainerFilesystem("/media/YouTube/AI", null), false);
});

test("a volume mounted above the media folder covers every download folder in it", () => {
  const above = `${MOUNTINFO}1391 1361 253:1 /Data /data rw,relatime - ext4 /dev/mapper/cachedev1 rw\n`;
  assert.equal(inContainerFilesystem("/data/media/YouTube/AI", above), false);
});

test("a root filesystem that is not a container's overlay keeps its files", () => {
  const host = "1 0 253:1 / / rw,relatime - ext4 /dev/root rw\n";
  assert.equal(inContainerFilesystem("/tmp/media/YouTube/AI", host), false);
});
