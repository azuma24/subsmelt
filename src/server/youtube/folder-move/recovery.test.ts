import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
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
const { moveFolder, planFolderMove, playlistWithPendingMove, resumeFolderMove } = await import("./index.js");
const { applySteps } = await import("./steps.js");
const { buildMove, rootsOf } = await import("./plan.js");
const { rewriteRecords } = await import("./records.js");

const resolves = (videoId: string) => {
  const row = videoRow(videoId);
  return fs.existsSync(path.join(MEDIA, row.media_path)) && fs.existsSync(row.note_path);
};

/** Starts a move of Latest to Serenity and stops it, as a killed process would, after every rename and before the records. */
function stopAfterRenames() {
  const { move } = buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  assert.equal(applySteps(move.steps, rootsOf(store)), null);
}

test("a move stopped after its renames is finished when Docker or a sync tool has made the old folders again", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  stopAfterRenames();
  fs.mkdirSync(path.join(MEDIA, "YouTube", "Latest"));
  fs.mkdirSync(path.join(NOTES, "Latest"));

  assert.equal(resumeFolderMove(deps)?.kind, "moved");
  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity");
  assert.equal(videoRow("serenity001").media_path, "YouTube/Serenity/Talk serenity001 [serenity001].m4a");
  assert.ok(resolves("serenity001"));
  assert.equal(intent.readIntent(), null);
});

test("a stopped move whose old folder came back holding files stays stopped, then finishes once that folder is cleared", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  stopAfterRenames();
  const stray = path.join(MEDIA, "YouTube", "Latest", "stray.txt");
  fs.mkdirSync(path.dirname(stray));
  fs.writeFileSync(stray, "someone else's");

  const stopped = resumeFolderMove(deps);
  assert.equal(stopped?.kind === "failed" && stopped.failure.state, "pending");
  assert.ok(intent.readIntent(), "the record of the move is kept");
  assert.ok(fs.existsSync(path.join(MEDIA, "YouTube", "Serenity", "Talk serenity001 [serenity001].m4a")));
  assert.ok(fs.existsSync(stray));

  fs.rmSync(stray);
  assert.equal(resumeFolderMove(deps)?.kind, "moved");
  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity");
  assert.ok(resolves("serenity001"));
  assert.equal(intent.readIntent(), null);
});

test("a move stopped after its records were rewritten keeps its record until its files are where the records say", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const { move } = buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  applySteps(move.steps, rootsOf(store));
  rewriteRecords(store, move, rootsOf(store), "2026-12-08T11:00:00.000Z");
  // The notes volume is away at the next start.
  fs.renameSync(path.join(NOTES, "Serenity"), path.join(tmp, "notes-away"));

  const away = resumeFolderMove(deps);
  assert.equal(away?.kind === "failed" && away.failure.state, "pending");
  const kept = intent.readIntent();
  assert.equal(kept?.kind === "readable" && kept.phase, "committed");

  fs.renameSync(path.join(tmp, "notes-away"), path.join(NOTES, "Serenity"));
  assert.equal(resumeFolderMove(deps)?.kind, "moved");
  assert.ok(resolves("serenity001"));
  assert.equal(intent.readIntent(), null);
});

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
  const kept = intent.readIntent();
  assert.equal(kept?.kind === "readable" && kept.move.folder.to, "Serenity");

  fs.renameSync(path.join(tmp, "unmounted"), path.join(MEDIA, "YouTube"));
  assert.equal(resumeFolderMove(deps)?.kind, "moved");
  assert.ok(fs.existsSync(path.join(MEDIA, videoRow("serenity001").media_path)));
  assert.equal(intent.readIntent(), null);
});

test("a record of a move that cannot be read keeps its playlist held and refuses new moves, and does not stop the start", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Anchor", ["anchor00001"]);
  stopAfterRenames();
  db.prepare("UPDATE youtube_folder_moves SET move = '{not json'").run();

  const resumed = resumeFolderMove(deps);
  assert.equal(resumed?.kind, "unreadable");
  assert.equal(playlistWithPendingMove(), SERENITY);
  assert.ok(intent.readIntent()?.error, "the record is kept and marked stopped");
  for (const playlist of [SERENITY, ANCHOR])
    assert.equal(planFolderMove(deps, playlist, "Elsewhere").refusal?.code, "move_pending", playlist);
});

test("a record whose JSON is not a folder move is unreadable too", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  stopAfterRenames();
  db.prepare("UPDATE youtube_folder_moves SET move = ?").run(JSON.stringify({ playlistId: SERENITY, steps: "all" }));
  assert.equal(resumeFolderMove(deps)?.kind, "unreadable");
  assert.equal(playlistWithPendingMove(), SERENITY);
});
