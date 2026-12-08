import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
  active,
  db,
  deps,
  follow,
  intent,
  MEDIA,
  NOTES,
  SERENITY,
  store,
  videoRow,
} from "./folder-move.fixtures.js";

const { findPlaylist } = await import("../playlists.js");
const { changingFiles, folderMoveRunning, untilNoFolderMove } = await import("../../folder-move-lock.js");
const { finishFolderMove, folderMoveReport, folderReservedBy, forgetFolderMove, moveFolder, planFolderMove } =
  await import("./index.js");
const { resumeFolderMoves, stoppedMove } = await import("./index.js");
/** A start with one stopped move: what became of it, or null when none waited. */
const resumeFolderMove = async (given: typeof deps) => (await resumeFolderMoves(given))[0] ?? null;
const { moveForward, viewOf } = await import("./steps.js");
const { buildMove, rootsOf } = await import("./plan.js");

const LATEST = path.join(MEDIA, "YouTube", "Latest");
const SERENITY_DIR = path.join(MEDIA, "YouTube", "Serenity");
const OLD_MEDIA = "YouTube/Latest/Talk serenity001 [serenity001].m4a";
const roots = rootsOf(store);

async function recordMove() {
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  return move;
}

async function stopAfterRenames() {
  const move = await recordMove();
  assert.equal(await moveForward(move, await viewOf(move, roots), roots, () => undefined), null);
  return move;
}

const state = () => ({
  disk: [MEDIA, NOTES].flatMap((root) =>
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .map(
        (entry) =>
          `${path.join(entry.parentPath, entry.name)} ${entry.isFile() ? fs.statSync(path.join(entry.parentPath, entry.name)).mtimeMs : "dir"}`,
      )
      .sort(),
  ),
  videos: db.prepare("SELECT * FROM youtube_videos ORDER BY video_id").all(),
  jobs: db.prepare("SELECT * FROM jobs ORDER BY id").all(),
  playlists: db.prepare("SELECT * FROM youtube_playlists ORDER BY id").all(),
  move: db.prepare("SELECT * FROM youtube_folder_moves").all(),
});

test("the dry run counts what a move would relocate and gives every reason against it, and changes nothing", async () => {
  follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  const before = state();

  const plan = await planFolderMove(deps, SERENITY, "Serenity");
  assert.deepEqual([plan.media.files, plan.notes?.files, plan.backups, plan.bytes], [8, 2, 0, 8 * 11 + 2 * 16]);
  assert.deepEqual([plan.refusal, plan.refusals], [null, []]);

  // Two things in the way at once are both named, not only the first.
  fs.mkdirSync(SERENITY_DIR);
  fs.writeFileSync(path.join(SERENITY_DIR, "someone else's.txt"), "x");
  active.add("serenity001");
  const refused = await planFolderMove(deps, SERENITY, "Serenity");
  assert.deepEqual(
    refused.refusals.map((refusal) => refusal.code),
    ["target_exists", "busy"],
  );
  assert.equal(refused.refusal?.code, "target_exists");
  fs.rmSync(SERENITY_DIR, { recursive: true });
  assert.deepEqual(state(), before);
});

test("while a move is unfinished its old and new folders are kept from new follows, by the playlist's name", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  assert.equal(folderReservedBy(deps, "Serenity"), null);
  await stopAfterRenames();
  fs.rmSync(SERENITY_DIR, { recursive: true });
  await resumeFolderMove(deps);

  for (const folder of ["Serenity", "serenity", "Latest", "Serenity/Talks", " Serenity "])
    assert.equal(folderReservedBy(deps, folder)?.id, SERENITY, folder);
  assert.equal(folderReservedBy(deps, "Anchor"), null);
  assert.deepEqual(stoppedMove(SERENITY)?.from, "Latest");
  assert.deepEqual(stoppedMove(SERENITY)?.to, "Serenity");
  assert.equal(stoppedMove(ANCHOR), null);
});

test("a second move asked for while one runs is refused by the running playlist's name, and work waits for the lock", async () => {
  follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  follow(ANCHOR, "Anchor", ["anchor00001"]);
  const told: { done: number; total: number }[] = [];
  const announce = (_event: string, data: object) => told.push(data as { done: number; total: number });

  const first = moveFolder({ ...deps, announce }, SERENITY, "Serenity");
  assert.equal(folderMoveRunning()?.playlistId, SERENITY);
  let waited = false;
  const waiter = untilNoFolderMove().then(() => {
    waited = true;
    return folderMoveRunning();
  });
  const second = await moveFolder(deps, ANCHOR, "Elsewhere");
  assert.equal(second.kind, "refused");
  assert.equal(second.kind === "refused" && second.plan.refusal?.code, "move_pending");
  assert.equal(
    second.kind === "refused" && second.plan.refusal?.code === "move_pending" && second.plan.refusal.playlist.id,
    SERENITY,
  );
  assert.equal(waited, false);

  assert.equal((await first).kind, "moved");
  assert.equal(await waiter, null);
  assert.equal(folderMoveRunning(), null);
  assert.deepEqual(told.at(-1), { playlistId: SERENITY, done: 10, total: 10 });
  assert.equal(findPlaylist(ANCHOR)?.folder, "Anchor");
});

test("a move waits for work that is changing a file's time, and work that would change one waits for the move", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  const uploaded = new Date("2026-11-20T08:00:00Z");
  const dating = changingFiles(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Still at its old path: the move has not listed or renamed anything yet.
    fs.utimesSync(video!.media, uploaded, uploaded);
  });
  const moving = moveFolder(deps, SERENITY, "Serenity");
  let datedLate = false;
  const late = changingFiles(async () => {
    datedLate = folderMoveRunning() === null;
  });

  await dating;
  assert.equal((await moving).kind, "moved");
  await late;
  assert.equal(datedLate, true);
  assert.equal(fs.statSync(path.join(SERENITY_DIR, "Talk serenity001 [serenity001].m4a")).mtimeMs, uploaded.getTime());
});

test("Forget this move is refused while the move's files are in the folder the records do not name, and names them", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await stopAfterRenames();
  const outcome = await forgetFolderMove(deps, SERENITY);
  assert.equal(outcome.kind, "unresolved");
  const forget = outcome.kind === "unresolved" ? outcome.report.forget : null;
  assert.deepEqual([forget?.allowed, forget?.reason, forget?.files.count], [false, "in_other_folder", 5]);
  assert.equal(forget?.files.names[0], "YouTube/Serenity/Talk serenity001 [serenity001].en.srt");
  assert.ok(intent.readIntent(SERENITY));
  assert.equal((await forgetFolderMove(deps, ANCHOR)).kind, "none");
});

test("a move that cannot be proven is forgotten only when every file its records name is on disk, and then nothing changes", async () => {
  follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  await recordMove();
  // A restore from a backup: the same names, but not the files the move listed.
  const restored = path.join(LATEST, "Talk serenity002 [serenity002].m4a");
  fs.writeFileSync(restored, "restored from a backup");
  const stopped = await finishFolderMove(deps, SERENITY);
  assert.equal(stopped.kind === "failed" && stopped.failure.cause, "is not the file the move listed");
  const report = await folderMoveReport(deps, SERENITY);
  assert.deepEqual(
    [report?.canFinish, report?.files?.changed_old, report?.forget],
    [false, 1, { allowed: true, reason: null, files: { count: 0, names: [] } }],
  );
  assert.deepEqual(report?.stoppedBy, [
    {
      state: "changed_old",
      files: { count: 1, names: ["YouTube/Latest/Talk serenity002 [serenity002].m4a"] },
    },
  ]);

  const { move: _record, ...before } = state();
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "forgotten");
  const { move: record, ...after } = state();
  assert.deepEqual(after, before);
  assert.deepEqual(record, []);
  assert.equal(videoRow("serenity001").media_path, OLD_MEDIA);
});

test("a move none of whose files has moved is forgotten even after one was deleted for good", async () => {
  follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  await recordMove();
  fs.rmSync(path.join(LATEST, "Talk serenity002 [serenity002].m4a"));
  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "failed");

  const { move: _record, ...before } = state();
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "forgotten");
  const { move: record, ...after } = state();
  assert.deepEqual([after, record], [before, []]);
});

test("nothing is forgotten while the download folder is empty, as an unmounted volume is", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await recordMove();
  fs.renameSync(path.join(MEDIA, "YouTube"), path.join(MEDIA, "..", "youtube-away"));
  fs.mkdirSync(path.join(MEDIA, "YouTube"));
  try {
    const outcome = await forgetFolderMove(deps, SERENITY);
    assert.equal(outcome.kind === "unresolved" && outcome.report.forget.reason, "volume_away");
    assert.ok(intent.readIntent(SERENITY));
  } finally {
    fs.rmdirSync(path.join(MEDIA, "YouTube"));
    fs.renameSync(path.join(MEDIA, "..", "youtube-away"), path.join(MEDIA, "YouTube"));
  }
});

test("a move whose record cannot be read is forgotten once the playlist's own rows all name files on disk", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  await recordMove();
  db.prepare("UPDATE youtube_folder_moves SET move = '{not json'").run();
  await resumeFolderMove(deps);

  fs.renameSync(video!.translation, `${video!.translation}.away`);
  const report = await folderMoveReport(deps, SERENITY);
  assert.deepEqual([report?.readable, report?.canFinish, report?.files], [false, false, null]);
  assert.deepEqual(report?.forget, {
    allowed: false,
    reason: "not_on_disk",
    files: { count: 1, names: [video!.translation] },
  });
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "unresolved");
  assert.equal(intent.pendingMoves()[0]?.playlistId, SERENITY);

  fs.renameSync(`${video!.translation}.away`, video!.translation);
  const { move: _record, ...before } = state();
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "forgotten");
  const { move: record, ...after } = state();
  assert.deepEqual([after, record], [before, []]);
  assert.equal((await planFolderMove(deps, SERENITY, "Serenity")).refusal, null);
});
