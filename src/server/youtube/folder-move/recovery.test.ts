import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  db,
  deps,
  follow,
  intent,
  jobRow,
  listing,
  MEDIA,
  NOTES,
  ORIGINALS,
  SERENITY,
  store,
  tmp,
  videoRow,
} from "./folder-move.fixtures.js";

const { findPlaylist, readPlaylists, removePlaylist } = await import("../playlists.js");
const { moveFolder, resumeFolderMove } = await import("./index.js");
const { applySteps } = await import("./steps.js");
const { buildMove, rootsOf } = await import("./plan.js");

test("a move cut short after any rename is finished by the next start, and finishing twice changes nothing", () => {
  for (const renamesBeforeCrash of [0, 1, 2, 3]) {
    for (const followed of readPlaylists()) removePlaylist(followed.id);
    db.prepare("DELETE FROM jobs").run();
    db.prepare("DELETE FROM youtube_videos").run();
    for (const dir of [MEDIA, NOTES, ORIGINALS]) fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(NOTES, { recursive: true });
    const [video] = follow(SERENITY, "Latest", ["serenity001"]);
    fs.mkdirSync(path.join(ORIGINALS, "YouTube", "Latest"), { recursive: true });
    fs.writeFileSync(path.join(ORIGINALS, "YouTube", "Latest", "x.srt"), "original");

    const { move } = buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
    assert.ok(move);
    intent.writeIntent(move);
    applySteps(move.steps.slice(0, renamesBeforeCrash), rootsOf(store));
    assert.equal(videoRow("serenity001").media_path, "YouTube/Latest/Talk serenity001 [serenity001].m4a");

    const resumed = resumeFolderMove(deps);
    assert.equal(resumed?.kind, "moved", `after ${renamesBeforeCrash} renames`);
    assert.equal(findPlaylist(SERENITY)?.folder, "Serenity");
    assert.ok(fs.existsSync(path.join(MEDIA, videoRow("serenity001").media_path)));
    assert.ok(fs.existsSync(videoRow("serenity001").note_path));
    assert.ok(fs.existsSync(jobRow(video.jobId).srt_path));
    assert.ok(fs.existsSync(path.join(ORIGINALS, "YouTube", "Serenity", "x.srt")));
    assert.equal(resumeFolderMove(deps), null);
  }
});

test("a move whose rename fails puts every file back and leaves the records as they were", () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  fs.chmodSync(NOTES, 0o500);
  try {
    const failed = moveFolder(deps, SERENITY, "Serenity");
    assert.equal(failed.kind, "failed");
    assert.equal(failed.kind === "failed" && failed.failure.state, "unchanged");
  } finally {
    fs.chmodSync(NOTES, 0o755);
  }
  assert.ok(fs.existsSync(video.media) && fs.existsSync(video.note));
  assert.equal(listing(path.join(MEDIA, "YouTube", "Serenity")), null);
  assert.equal(videoRow("serenity001").media_path, "YouTube/Latest/Talk serenity001 [serenity001].m4a");
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.equal(intent.readIntent(), null);
});

test("a stopped move whose folders are away at the next start waits for them instead of guessing", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const { move } = buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  applySteps(move.steps.slice(0, 1), rootsOf(store));
  // The media volume is not mounted yet: its folder is in neither place.
  fs.renameSync(path.join(MEDIA, "YouTube"), path.join(tmp, "unmounted"));
  const away = resumeFolderMove(deps);
  assert.equal(away?.kind === "failed" && away.failure.state, "pending");
  assert.equal(intent.readIntent()?.move.folder.to, "Serenity");

  fs.renameSync(path.join(tmp, "unmounted"), path.join(MEDIA, "YouTube"));
  assert.equal(resumeFolderMove(deps)?.kind, "moved");
  assert.ok(fs.existsSync(path.join(MEDIA, videoRow("serenity001").media_path)));
  assert.equal(intent.readIntent(), null);
});
