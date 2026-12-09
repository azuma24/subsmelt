import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
  db,
  denyReading,
  deps,
  everyFile,
  follow,
  FRENCH,
  intent,
  jobRow,
  MEDIA,
  NOTES,
  SERENITY,
  store,
  videoRow,
} from "./folder-move.fixtures.js";

const { createJob } = await import("../../db.js");
const { findPlaylist } = await import("../playlists.js");
const { moveFolders } = await import("./batch.js");
const { diskPath, pruneEmpty } = await import("./disk.js");
const { finishFolderMove, finishFolderMoveAsFound, folderMoveReport, forgetFolderMove, moveFolder } = await import(
  "./index.js"
);
const { planFolderMove, resumeFolderMoves, stoppedMove } = await import("./index.js");
const { buildMove, rootsOf } = await import("./plan.js");
const { moveForward, viewOf } = await import("./steps.js");

const YOUTUBE = path.join(MEDIA, "YouTube");
const LATEST = path.join(YOUTUBE, "Latest");
const SERENITY_DIR = path.join(YOUTUBE, "Serenity");
const roots = rootsOf(store);
const EACCES = /EACCES: permission denied/;

async function recordMove() {
  const { move, plan } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move, JSON.stringify(plan.refusals));
  intent.writeIntent(move);
  return move;
}

type Recorded = Awaited<ReturnType<typeof recordMove>>;

function moveByHand(move: Recorded, match: (from: string) => boolean) {
  for (const entry of move.entries.filter((listed) => match(listed.from))) {
    fs.mkdirSync(path.dirname(diskPath(roots, entry.tree, entry.to)), { recursive: true });
    fs.renameSync(diskPath(roots, entry.tree, entry.from), diskPath(roots, entry.tree, entry.to));
  }
}

/** Runs the work while the folder cannot be read, and gives back what it returned. */
async function unreadable<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const allow = denyReading(dir);
  try {
    return await work();
  } finally {
    allow();
  }
}

const rowsResolve = () =>
  (db.prepare("SELECT video_id FROM youtube_videos").pluck().all() as string[]).every((videoId) => {
    const row = videoRow(videoId);
    return fs.existsSync(path.join(MEDIA, row.media_path)) && fs.existsSync(row.note_path);
  });

test("a move is refused, with nothing changed, while a folder in the one it would move cannot be read", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const extras = path.join(LATEST, "extras");
  fs.mkdirSync(extras);
  const bonus = path.join(extras, "Bonus.en.srt");
  fs.writeFileSync(bonus, "bonus");
  const job = Number(
    createJob({
      task_id: FRENCH,
      srt_path: bonus,
      output_path: path.join(extras, "Bonus.fr.srt"),
      video_path: null,
      status: "done",
    }).lastInsertRowid,
  );
  const before = everyFile();

  const [preview, outcome] = await unreadable(extras, async () => [
    await planFolderMove(deps, SERENITY, "Serenity"),
    await moveFolder(deps, SERENITY, "Serenity"),
  ]);

  assert.deepEqual([preview.refusal?.code, outcome.kind], ["unreadable", "refused"]);
  const refusal = outcome.plan.refusal;
  assert.ok(refusal?.code === "unreadable");
  assert.equal(refusal.path, "YouTube/Latest/extras");
  assert.match(refusal.system, EACCES);
  assert.deepEqual(everyFile(), before);
  assert.deepEqual(
    [jobRow(job).srt_path, stoppedMove(SERENITY), findPlaylist(SERENITY)?.folder],
    [bonus, null, "Latest"],
  );
});

test("Forget this move is refused while the folder that holds the move's files cannot be read", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  fs.rmSync(video!.note);
  db.prepare("UPDATE youtube_videos SET note_path = NULL").run();
  const move = await recordMove();
  assert.equal(await moveForward(move, await viewOf(move, roots), roots, () => undefined), null);
  assert.equal(fs.readdirSync(SERENITY_DIR).length, 4, "every file is in the new folder");

  const [report, forgot] = await unreadable(SERENITY_DIR, async () => [
    await folderMoveReport(deps, SERENITY),
    await forgetFolderMove(deps, SERENITY),
  ]);

  assert.deepEqual(
    [report?.files, report?.canFinish, report?.asFound, report?.forget.allowed, report?.forget.reason],
    [null, false, null, false, "unreadable"],
    "a folder that cannot be read counts no file as missing",
  );
  assert.ok(report?.blocked?.code === "unreadable");
  assert.deepEqual([report.blocked.path, EACCES.test(report.blocked.system)], ["YouTube/Serenity", true]);
  assert.equal(forgot.kind, "unresolved");
  assert.ok(stoppedMove(SERENITY), "the record is kept");
  assert.equal(fs.readdirSync(SERENITY_DIR).length, 4);

  const finished = await finishFolderMove(deps, SERENITY);
  assert.equal(finished.kind, "moved", "once the folder can be read the move finishes");
  assert.ok(fs.existsSync(path.join(MEDIA, videoRow("serenity001").media_path)));
});

test("Finish with what is there does nothing while a folder of the move cannot be read", async () => {
  follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const move = await recordMove();
  moveByHand(move, (from) => from.includes("[serenity001]") && !from.endsWith(".md"));
  const token = (await folderMoveReport(deps, SERENITY))!.asFound!.token;
  const before = everyFile();

  const [report, asFound, finish] = await unreadable(LATEST, async () => [
    await folderMoveReport(deps, SERENITY),
    await finishFolderMoveAsFound(deps, SERENITY, token),
    await finishFolderMove(deps, SERENITY),
  ]);

  assert.deepEqual([report?.files, report?.asFound, report?.blocked?.code], [null, null, "unreadable"]);
  for (const outcome of [asFound, finish]) {
    assert.ok(outcome.kind === "failed", outcome.kind);
    assert.deepEqual([outcome.failure.state, outcome.failure.path], ["pending", "YouTube/Latest"]);
    assert.ok(outcome.failure.cause.code === "unreadable" && EACCES.test(outcome.failure.cause.system));
  }
  assert.deepEqual(everyFile(), before);
  assert.ok(stoppedMove(SERENITY));
  assert.equal(videoRow("serenity002").media_path, "YouTube/Latest/Talk serenity002 [serenity002].m4a");
  assert.ok(rowsResolve() || videoRow("serenity001").media_path.startsWith("YouTube/Latest/"));
});

test("a start with a stopped move whose folder cannot be read keeps the move and goes on", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await recordMove();
  const before = everyFile();
  const outcomes = await unreadable(LATEST, () => resumeFolderMoves(deps));
  assert.equal(outcomes.length, 1);
  const [outcome] = outcomes;
  assert.ok(outcome?.kind === "failed" && outcome.failure.cause.code === "unreadable");
  assert.deepEqual(everyFile(), before);
  assert.match(intent.readIntent(SERENITY)?.error ?? "", /YouTube\/Latest: cannot be read/);
  assert.equal((await resumeFolderMoves(deps))[0]?.kind, "moved");
  assert.ok(rowsResolve());
});

test("a move whose files cannot be proven back, because the disk stopped answering, keeps its record", async () => {
  follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const link = fs.promises.link;
  const denied: { allow?: () => void } = {};
  let links = 0;
  // The second file's move fails, and from then on the new folder cannot be read.
  fs.promises.link = (async (from: fs.PathLike, to: fs.PathLike) => {
    if (++links < 2) return link(from, to);
    denied.allow ??= denyReading(SERENITY_DIR);
    throw Object.assign(new Error("EIO: i/o error, link"), { code: "EIO" });
  }) as typeof link;
  let outcome: Awaited<ReturnType<typeof moveFolder>>;
  try {
    outcome = await moveFolder(deps, SERENITY, "Serenity");
  } finally {
    fs.promises.link = link;
    denied.allow?.();
  }
  assert.ok(outcome.kind === "failed");
  assert.equal(outcome.failure.state, "pending", "nothing says every file is back");
  assert.ok(stoppedMove(SERENITY));
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "moved");
  assert.ok(rowsResolve());
});

test("no move of a list starts while the download folder cannot be read", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const before = everyFile();
  const report = await unreadable(YOUTUBE, () => moveFolders(deps, [{ playlistId: SERENITY, folder: "Serenity" }]));
  assert.deepEqual([report.refusal?.code, report.finished, report.moves[0]?.state], ["unreadable", false, "not_run"]);
  assert.deepEqual(everyFile(), before);
});

test("a notes folder that cannot be read refuses the move instead of leaving its notes behind", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const before = everyFile();
  const outcome = await unreadable(path.join(NOTES, "Latest"), () => moveFolder(deps, SERENITY, "Serenity"));
  assert.deepEqual([outcome.kind, outcome.plan.refusal?.code], ["refused", "unreadable"]);
  assert.deepEqual(everyFile(), before);
  assert.equal(stoppedMove(SERENITY), null);
});

test("a folder that cannot be read is not removed as an emptied one, and what is in it stays", async () => {
  const dir = path.join(MEDIA, "Emptied");
  fs.mkdirSync(path.join(dir, "inner"), { recursive: true });
  fs.writeFileSync(path.join(dir, "inner", "kept.srt"), "kept");
  await unreadable(dir, () => pruneEmpty(MEDIA, dir));
  assert.equal(fs.readFileSync(path.join(dir, "inner", "kept.srt"), "utf8"), "kept");
});
