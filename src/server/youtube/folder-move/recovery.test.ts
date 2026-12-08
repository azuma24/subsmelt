import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
  db,
  deps,
  follow,
  forgetMove,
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
const { finishFolderMove, folderMoveReport, moveFolder, planFolderMove, resumeFolderMoves } = await import(
  "./index.js"
);
/** A start with one stopped move: what became of it, or null when none waited. */
const resumeFolderMove = async (given: typeof deps) => (await resumeFolderMoves(given))[0] ?? null;
const { provesMoved } = await import("./classify.js");
const { diskPath } = await import("./disk.js");
const { moveForward, viewOf } = await import("./steps.js");
const { buildMove, rootsOf } = await import("./plan.js");
const { rewriteRecords } = await import("./records.js");

const LATEST = path.join(MEDIA, "YouTube", "Latest");
const SERENITY_DIR = path.join(MEDIA, "YouTube", "Serenity");
const OLD_MEDIA = "YouTube/Latest/Talk serenity001 [serenity001].m4a";
const NEW_MEDIA = "YouTube/Serenity/Talk serenity001 [serenity001].m4a";
const roots = rootsOf(store);
const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(3, "0")}`);

const resolves = (videoId: string) => {
  const row = videoRow(videoId);
  return fs.existsSync(path.join(MEDIA, row.media_path)) && fs.existsSync(row.note_path);
};

/** Every file under the three roots, so a test can say that none was deleted. */
const everyFile = () =>
  [MEDIA, NOTES, ORIGINALS]
    .flatMap((root) =>
      fs.existsSync(root)
        ? fs
            .readdirSync(root, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => entry.name)
        : [],
    )
    .sort();

/** Records a move of Latest to Serenity and stops before its first rename, as a process killed there would. */
async function recordMove() {
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  return move;
}

/** The same, stopped after every rename and before the records. */
async function stopAfterRenames() {
  const move = await recordMove();
  assert.equal(await moveForward(move, await viewOf(move, roots), roots, () => undefined), null);
  return move;
}

async function stoppedWith(pattern: RegExp) {
  const outcome = await resumeFolderMove(deps);
  assert.equal(outcome?.kind === "failed" && outcome.failure.state, "pending");
  const kept = intent.readIntent(SERENITY);
  assert.match(kept?.error ?? "", pattern);
  assert.equal(videoRow("serenity001").media_path, OLD_MEDIA, "no record names a folder its file is not in");
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
}

test("a move stopped after its renames is finished when Docker or a sync tool has made the old folders again", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await stopAfterRenames();
  fs.mkdirSync(LATEST);
  fs.mkdirSync(path.join(NOTES, "Latest"));

  assert.equal((await resumeFolderMove(deps))?.kind, "moved");
  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity");
  assert.equal(videoRow("serenity001").media_path, NEW_MEDIA);
  assert.ok(resolves("serenity001"));
  assert.equal(intent.readIntent(SERENITY), null);
});

test("a file that appears in the old folder while a move is stopped is not the move's: it stays, and the move finishes", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await stopAfterRenames();
  const stray = path.join(LATEST, "stray.txt");
  fs.mkdirSync(LATEST);
  fs.writeFileSync(stray, "someone else's");

  assert.equal((await resumeFolderMove(deps))?.kind, "moved");
  assert.ok(fs.existsSync(stray));
  assert.equal(listing(SERENITY_DIR)?.includes("stray.txt"), false);
  assert.ok(resolves("serenity001"));
  assert.equal(intent.readIntent(SERENITY), null);
});

test("a download that arrives in the old folder while a move is stopped keeps its place and its record", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await stopAfterRenames();
  fs.mkdirSync(LATEST);
  const arrived = "YouTube/Latest/Talk serenity900 [serenity900].m4a";
  fs.writeFileSync(path.join(MEDIA, arrived), "new");
  db.prepare(
    `INSERT INTO youtube_videos (video_id, playlist_id, title, status, media_path, created_at, updated_at)
     VALUES ('serenity900', ?, 'Talk serenity900', 'done', ?, '2026-12-08', '2026-12-08')`,
  ).run(SERENITY, arrived);

  assert.equal((await resumeFolderMove(deps))?.kind, "moved");
  assert.equal(videoRow("serenity900").media_path, arrived);
  assert.ok(fs.existsSync(path.join(MEDIA, arrived)));
  assert.equal(videoRow("serenity001").media_path, NEW_MEDIA);
});

test("a shared-folder move whose new folder was deleted before the restart is stopped, not called finished", async () => {
  follow(SERENITY, "Latest", ids("serenity", 3));
  follow(ANCHOR, "Latest", ids("anchor00", 2));
  await stopAfterRenames();
  fs.rmSync(SERENITY_DIR, { recursive: true });
  const left = everyFile();

  await stoppedWith(/is missing from both folders \(and 11 more\)/);
  assert.deepEqual(everyFile(), left);
  const report = await folderMoveReport(deps, SERENITY);
  assert.deepEqual([report?.canFinish, report?.files?.missing, report?.files?.new], [false, 12, 3]);
  const [missing] = report?.stoppedBy ?? [];
  assert.deepEqual([report?.stoppedBy.length, missing?.state, missing?.files.count], [1, "missing", 12]);
  assert.equal(missing?.files.names[0], "YouTube/Latest/Talk serenity001 [serenity001].en.srt");
});

test("a whole-folder move whose new folder was deleted and whose old folder was made again empty is stopped", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await stopAfterRenames();
  fs.rmSync(SERENITY_DIR, { recursive: true });
  fs.mkdirSync(LATEST);

  await stoppedWith(/is missing from both folders/);
});

test("an old folder emptied outside the app and a new folder holding another follow's files is not a finished move", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await recordMove();
  fs.renameSync(LATEST, path.join(tmp, "holding"));
  fs.mkdirSync(LATEST);
  fs.mkdirSync(SERENITY_DIR);
  const theirs = path.join(SERENITY_DIR, "Other talk [other000001].m4a");
  fs.writeFileSync(theirs, "other");

  await stoppedWith(/is missing from both folders/);
  assert.equal(fs.readFileSync(theirs, "utf8"), "other");

  // Put back, the move's own files go over beside the other follow's, which stay as they were.
  fs.rmdirSync(LATEST);
  fs.renameSync(path.join(tmp, "holding"), LATEST);
  assert.equal((await resumeFolderMove(deps))?.kind, "moved");
  assert.equal(videoRow("serenity001").media_path, NEW_MEDIA);
  assert.equal(fs.readFileSync(theirs, "utf8"), "other");
  assert.ok(resolves("serenity001"));
});

test("moved files deleted by hand stop the move with a count of them, and a second start changes nothing", async () => {
  follow(SERENITY, "Latest", ids("serenity", 3));
  follow(ANCHOR, "Latest", ["anchor00001"]);
  await stopAfterRenames();
  fs.rmSync(path.join(SERENITY_DIR, "Talk serenity002 [serenity002].m4a"));
  fs.rmSync(path.join(SERENITY_DIR, "Talk serenity003 [serenity003].en.srt"));

  await stoppedWith(/is missing from both folders \(and 1 more\)/);
  const files = everyFile();
  const record = db.prepare("SELECT * FROM youtube_folder_moves").get();
  await stoppedWith(/is missing from both folders \(and 1 more\)/);
  assert.deepEqual(everyFile(), files);
  assert.deepEqual(db.prepare("SELECT * FROM youtube_folder_moves").get(), record);
});

test("a file put where a moved one was, but not the one the move listed, stops the move", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const move = await stopAfterRenames();
  fs.writeFileSync(path.join(MEDIA, NEW_MEDIA), "a different file of the same name");

  await stoppedWith(/is not the file the move listed/);
  assert.equal(provesMoved((await viewOf(move, roots)).standing), false);
});

test("a move stopped after its records were rewritten keeps its record until its files are where the records say", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const move = await stopAfterRenames();
  const view = await viewOf(move, roots);
  assert.ok(provesMoved(view.standing));
  rewriteRecords(store, move, roots, view.standing, view.leftAtOld, "2026-12-08T11:00:00.000Z");
  // The notes volume is away at the next start.
  fs.renameSync(path.join(NOTES, "Serenity"), path.join(tmp, "notes-away"));

  const away = await resumeFolderMove(deps);
  assert.equal(away?.kind === "failed" && away.failure.state, "pending");
  const kept = intent.readIntent(SERENITY);
  assert.equal(kept?.kind === "readable" && kept.phase, "committed");

  fs.renameSync(path.join(tmp, "notes-away"), path.join(NOTES, "Serenity"));
  assert.equal((await resumeFolderMove(deps))?.kind, "moved");
  assert.ok(resolves("serenity001"));
  assert.equal(intent.readIntent(SERENITY), null);
});

test("a move cut short after any rename is finished by the next start, and finishing twice changes nothing", async () => {
  for (const shared of [false, true]) {
    for (let renamed = 0; ; renamed++) {
      for (const followed of readPlaylists()) removePlaylist(followed.id);
      for (const table of ["jobs", "youtube_videos"]) db.prepare(`DELETE FROM ${table}`).run();
      for (const dir of [MEDIA, NOTES, ORIGINALS]) fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(NOTES, { recursive: true });
      const [video] = follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
      if (shared) follow(ANCHOR, "Latest", ["anchor00001"]);
      fs.mkdirSync(path.join(ORIGINALS, "YouTube", "Latest"), { recursive: true });
      fs.writeFileSync(path.join(ORIGINALS, "YouTube", "Latest", "Talk serenity001 [serenity001].en.srt"), "original");

      const move = await recordMove();
      if (renamed > move.entries.length) {
        forgetMove();
        break;
      }
      for (const entry of move.entries.slice(0, renamed)) {
        fs.mkdirSync(path.dirname(diskPath(roots, entry.tree, entry.to)), { recursive: true });
        fs.renameSync(diskPath(roots, entry.tree, entry.from), diskPath(roots, entry.tree, entry.to));
      }
      const before = everyFile();

      const resumed = await resumeFolderMove(deps);
      const at = `${shared ? "shared" : "whole"} folder after ${renamed} of ${move.entries.length} renames`;
      assert.equal(resumed?.kind, "moved", at);
      assert.equal(findPlaylist(SERENITY)?.folder, "Serenity", at);
      assert.ok(resolves("serenity001") && resolves("serenity002"), at);
      assert.ok(fs.existsSync(jobRow(video!.jobId).srt_path) && fs.existsSync(jobRow(video!.jobId).output_path), at);
      assert.equal(listing(path.join(ORIGINALS, "YouTube", "Serenity"))?.length, 1, at);
      assert.deepEqual(everyFile(), before, at);
      assert.equal(await resumeFolderMove(deps), null, at);
      forgetMove();
    }
  }
});

test("a move whose rename fails puts every file back and leaves the records as they were", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  fs.chmodSync(NOTES, 0o500);
  try {
    const failed = await moveFolder(deps, SERENITY, "Serenity");
    assert.equal(failed.kind, "failed");
    assert.equal(failed.kind === "failed" && failed.failure.state, "unchanged");
  } finally {
    fs.chmodSync(NOTES, 0o755);
  }
  assert.ok(fs.existsSync(video!.media) && fs.existsSync(video!.note));
  assert.equal(listing(SERENITY_DIR), null);
  assert.equal(videoRow("serenity001").media_path, OLD_MEDIA);
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.equal(intent.readIntent(SERENITY), null);
});

test("a stopped move whose folders are away at the next start waits for them instead of guessing", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await stopAfterRenames();
  // The media volume is not mounted yet: its mount point is an empty folder.
  fs.renameSync(MEDIA, path.join(tmp, "unmounted"));
  fs.mkdirSync(MEDIA);
  await stoppedWith(/is missing from both folders/);
  assert.deepEqual((await finishFolderMove(deps, SERENITY)).kind, "failed");

  fs.rmdirSync(MEDIA);
  fs.renameSync(path.join(tmp, "unmounted"), MEDIA);
  assert.equal((await resumeFolderMove(deps))?.kind, "moved");
  assert.ok(resolves("serenity001"));
  assert.equal(intent.readIntent(SERENITY), null);
});

test("a record of a move that cannot be read keeps its playlist held and refuses new moves, and does not stop the start", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Anchor", ["anchor00001"]);
  await stopAfterRenames();
  db.prepare("UPDATE youtube_folder_moves SET move = '{not json'").run();

  const resumed = await resumeFolderMove(deps);
  assert.equal(resumed?.kind, "unreadable");
  assert.equal(intent.pendingMoves()[0]?.playlistId, SERENITY);
  assert.ok(intent.readIntent(SERENITY)?.error, "the record is kept and marked stopped");
  assert.equal((await planFolderMove(deps, SERENITY, "Elsewhere")).refusal?.code, "move_pending");
  assert.equal((await planFolderMove(deps, ANCHOR, "Elsewhere")).refusal, null, "another playlist still moves");
  assert.equal((await planFolderMove(deps, ANCHOR, "Serenity")).refusal?.code, "folder_reserved");
});

test("a record whose JSON is not a folder move this version knows is unreadable too", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await stopAfterRenames();
  const earlier = { playlistId: SERENITY, steps: [{ tree: "media", kind: "dir", from: "a", to: "b" }] };
  db.prepare("UPDATE youtube_folder_moves SET move = ?").run(JSON.stringify(earlier));
  assert.equal((await resumeFolderMove(deps))?.kind, "unreadable");
  assert.equal(intent.pendingMoves()[0]?.playlistId, SERENITY);
});
