import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
  config,
  db,
  denyReading,
  deps,
  everyFile,
  follow,
  intent,
  MEDIA,
  SERENITY,
  store,
  videoRow,
} from "./folder-move.fixtures.js";

const { findPlaylist, savePlaylist } = await import("../playlists.js");
const { diskPath } = await import("./disk.js");
const {
  finishFolderMove,
  finishFolderMoveAsFound,
  folderMoveReport,
  forgetFolderMove,
  resumeFolderMoves,
  stoppedMove,
} = await import("./index.js");
const { folderMoveHolding } = await import("../../folder-move-lock.js");
const { buildMove, rootsOf } = await import("./plan.js");
const { moveForward, viewOf } = await import("./steps.js");
const { rewriteRecords } = await import("./records.js");
const { provesMoved } = await import("./classify.js");

const YOUTUBE = path.join(MEDIA, "YouTube");
const LATEST = path.join(YOUTUBE, "Latest");
const SERENITY_DIR = path.join(YOUTUBE, "Serenity");
const roots = rootsOf(store);

async function recordMove() {
  const { move, plan } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move, JSON.stringify(plan.refusals));
  intent.writeIntent(move);
  return move;
}
const storedRecord = () => JSON.parse(db.prepare("SELECT move FROM youtube_folder_moves").pluck().get() as string);
const storeRecord = (record: object) =>
  db.prepare("UPDATE youtube_folder_moves SET move = ?").run(JSON.stringify(record));
const garble = () => db.prepare("UPDATE youtube_folder_moves SET move = '{not json'").run();

function moveByHand(move: Awaited<ReturnType<typeof recordMove>>, match: (from: string) => boolean) {
  for (const entry of move.entries.filter((listed) => match(listed.from))) {
    fs.mkdirSync(path.dirname(diskPath(roots, entry.tree, entry.to)), { recursive: true });
    fs.renameSync(diskPath(roots, entry.tree, entry.from), diskPath(roots, entry.tree, entry.to));
  }
}

test("a record that names folders other than its playlist's own is unreadable and moves nothing", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const films = path.join(MEDIA, "Films");
  fs.mkdirSync(films, { recursive: true });
  fs.writeFileSync(path.join(films, "Tide.mkv"), "film");
  const film = fs.statSync(path.join(films, "Tide.mkv"));
  fs.mkdirSync(path.join(YOUTUBE, "Anchor"), { recursive: true });
  fs.writeFileSync(path.join(YOUTUBE, "Anchor", "Keel.m4a"), "another folder under the download folder");
  const keel = fs.statSync(path.join(YOUTUBE, "Anchor", "Keel.m4a"));
  await recordMove();
  const good = storedRecord();
  const listed = (name: string, stat: fs.Stats) => ({
    media: [[name, stat.size, Math.round(stat.mtimeMs)]],
    notes: [],
    originals: [],
  });
  const crafted: [string, object][] = [
    [
      "a folder of the library outside the download folder",
      { ...good, media: { from: "Films", to: "Stolen" }, notes: null, files: listed("Tide.mkv", film) },
    ],
    [
      "another folder under the download folder",
      { ...good, media: { from: "YouTube/Anchor", to: "YouTube/Taken" }, files: listed("Keel.m4a", keel) },
    ],
    [
      "a destination that is not the one its name gives",
      { ...good, media: { from: good.media.from, to: "YouTube/Taken" } },
    ],
    ["a destination outside the download folder", { ...good, media: { from: good.media.from, to: "Films/Serenity" } }],
    ["a destination in another parent folder", { ...good, folder: { from: "Latest", to: "Deeper/Serenity" } }],
    ["a name that is no folder name", { ...good, folder: { from: "Latest", to: "CON" } }],
    ["a notes folder that is not the one its name gives", { ...good, notes: { from: "Latest", to: "Taken" } }],
    ["no notes folder where the names give one", { ...good, notes: null, files: { ...good.files, notes: [] } }],
    ["a source that is not the playlist's folder", { ...good, folder: { from: "Anchor", to: "Serenity" } }],
    ["a mode that does not fit its split", { ...good, mode: "split" }],
  ];
  const before = everyFile();
  for (const [what, record] of crafted) {
    storeRecord(record);
    const read = intent.readIntent(SERENITY);
    assert.deepEqual([read?.kind, read?.kind === "unreadable" && read.fault.code], ["unreadable", "folders"], what);
    assert.deepEqual(
      (await resumeFolderMoves(deps)).map((outcome) => outcome.kind),
      ["unreadable"],
      what,
    );
    assert.equal((await finishFolderMove(deps, SERENITY)).kind, "unreadable", what);
    assert.equal((await finishFolderMoveAsFound(deps, SERENITY, "any")).kind, "unreadable", what);
    assert.deepEqual(everyFile(), before, what);
    assert.ok(stoppedMove(SERENITY), what);
    assert.ok(folderMoveHolding(path.join(LATEST, "Talk serenity001 [serenity001].m4a")), what);
  }

  storeRecord(good);
  db.prepare("UPDATE youtube_folder_moves SET target = 'Taken'").run();
  assert.equal(intent.readIntent(SERENITY)?.kind, "unreadable", "the folders it is filed under are not its own");
  db.prepare("UPDATE youtube_folder_moves SET target = 'Serenity'").run();
  assert.equal(intent.readIntent(SERENITY)?.kind, "readable");
});

test("a record that would take a shared folder whole, or that the playlist no longer matches, is unreadable", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  await recordMove();
  const good = storedRecord();
  assert.equal(good.mode, "split");
  storeRecord({ ...good, mode: "whole", split: { media: false, notes: false } });
  assert.equal(intent.readIntent(SERENITY)?.kind, "unreadable");
  assert.equal((await resumeFolderMoves(deps))[0]?.kind, "unreadable");
  assert.ok(fs.existsSync(path.join(LATEST, "Talk anchor00001 [anchor00001].m4a")));

  storeRecord(good);
  assert.equal(intent.readIntent(SERENITY)?.kind, "readable");
  config.setSetting("youtube_download_dir", "Other");
  assert.equal(intent.readIntent(SERENITY)?.kind, "unreadable", "the download folder in Settings is another one now");
  config.setSetting("youtube_download_dir", "YouTube");
  assert.equal(intent.readIntent(SERENITY)?.kind, "readable");
  savePlaylist({ ...findPlaylist(SERENITY)!, folder: "Elsewhere" });
  assert.equal(intent.readIntent(SERENITY)?.kind, "unreadable", "the playlist uses another folder now");
  savePlaylist({ ...findPlaylist(SERENITY)!, folder: "Serenity" });
  assert.equal(
    intent.readIntent(SERENITY)?.kind,
    "unreadable",
    "its paths were not rewritten, so it still owns Latest",
  );
});

test("a move whose stored paths were rewritten is its playlist's own by the new folder", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const move = await recordMove();
  assert.equal(await moveForward(move, await viewOf(move, roots), roots, () => undefined), null);
  const after = await viewOf(move, roots);
  assert.ok(provesMoved(after.standing));
  rewriteRecords(store, move, roots, after.standing, after.leftAtOld, "2026-12-09T10:00:00.000Z");
  const read = intent.readIntent(SERENITY);
  assert.deepEqual([read?.kind, read?.kind === "readable" && read.phase], ["readable", "committed"]);
  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "moved");
});

test("Forget of a move whose record cannot be read names a file the move left in the folder the rows do not use", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const move = await recordMove();
  moveByHand(move, (from) => from.endsWith(".info.json"));
  garble();
  const stranded = "YouTube/Serenity/Talk serenity001 [serenity001].info.json";

  const report = await folderMoveReport(deps, SERENITY);
  assert.deepEqual(report?.forget, {
    allowed: false,
    reason: "in_other_folder",
    files: { count: 1, names: [stranded] },
  });
  const refused = await forgetFolderMove(deps, SERENITY);
  assert.equal(refused.kind, "unresolved");
  assert.ok(stoppedMove(SERENITY), "the record is kept while a file is unaccounted for");

  fs.renameSync(path.join(MEDIA, stranded), path.join(LATEST, path.basename(stranded)));
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "forgotten");
  assert.equal(stoppedMove(SERENITY), null);
});

test("in a folder other follows use, only this playlist's files count as left behind, in the notes too", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const move = await recordMove();
  assert.equal(await moveForward(move, await viewOf(move, roots), roots, () => undefined), null);
  const after = await viewOf(move, roots);
  assert.ok(provesMoved(after.standing));
  rewriteRecords(store, move, roots, after.standing, after.leftAtOld, "2026-12-09T10:00:00.000Z");
  // Its rows name Serenity now. One of its files and one of its notes are back in the folder Anchor still uses.
  const media = "Talk serenity001 [serenity001].fr.srt";
  fs.renameSync(path.join(SERENITY_DIR, media), path.join(LATEST, media));
  const note = path.basename(videoRow("serenity001").note_path);
  fs.copyFileSync(videoRow("serenity001").note_path, path.join(roots.notes, "Latest", note));
  garble();

  const report = await folderMoveReport(deps, SERENITY);
  assert.equal(report?.forget.reason, "not_on_disk", "a file the rows name is gone from where they name it");
  fs.copyFileSync(path.join(LATEST, media), path.join(SERENITY_DIR, media));
  const again = await folderMoveReport(deps, SERENITY);
  assert.deepEqual(again?.forget, {
    allowed: false,
    reason: "in_other_folder",
    files: { count: 2, names: [`Latest/${note}`, `YouTube/Latest/${media}`] },
  });
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "unresolved");
  fs.rmSync(path.join(LATEST, media));
  fs.rmSync(path.join(roots.notes, "Latest", note));
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "forgotten");
  assert.ok(fs.existsSync(path.join(LATEST, "Talk anchor00001 [anchor00001].m4a")));
});

test("Forget of a move whose record cannot be read is refused while a folder it names cannot be read", async (t) => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const move = await recordMove();
  moveByHand(move, (from) => from.endsWith(".info.json"));
  garble();
  const allow = denyReading(SERENITY_DIR);
  t.after(allow);
  const report = await folderMoveReport(deps, SERENITY);
  assert.deepEqual(
    [report?.blocked?.code, report?.forget.allowed, report?.forget.reason],
    ["unreadable", false, "unreadable"],
  );
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "unresolved");
  assert.ok(stoppedMove(SERENITY));
});

test("a record that names no folder to look into is not forgotten", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await recordMove();
  garble();
  db.prepare("UPDATE youtube_folder_moves SET source = '../a', target = '/b'").run();
  const report = await folderMoveReport(deps, SERENITY);
  assert.deepEqual(report?.forget, { allowed: false, reason: "unknown_folders", files: { count: 0, names: [] } });
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "unresolved");
  assert.ok(stoppedMove(SERENITY));
});
