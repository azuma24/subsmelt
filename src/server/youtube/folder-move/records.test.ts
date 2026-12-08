import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ANCHOR, db, deps, follow, intent, MEDIA, NOTES, SERENITY, store, tmp } from "./folder-move.fixtures.js";

const { defaultPlaylistFields, findPlaylist, savePlaylist } = await import("../playlists.js");
const { moveFolders } = await import("./batch.js");
const { finishFolderMove, finishFolderMoveAsFound, folderMoveReport, forgetFolderMove } = await import("./index.js");
const { moveFolder, planFolderMove, resumeFolderMoves, stoppedMove } = await import("./index.js");
const { buildMove } = await import("./plan.js");

const YOUTUBE = path.join(MEDIA, "YouTube");
const TIDE = "PLtide0000000001";

async function recordMove(playlistId = SERENITY, folder = "Serenity") {
  const { move } = await buildMove(deps, findPlaylist(playlistId)!, folder);
  assert.ok(move);
  intent.writeIntent(move);
  return move;
}

const storedRecord = () =>
  JSON.parse(db.prepare("SELECT move FROM youtube_folder_moves WHERE playlist_id = ?").pluck().get(SERENITY) as string);
const store_ = (record: unknown) =>
  db.prepare("UPDATE youtube_folder_moves SET move = ? WHERE playlist_id = ?").run(JSON.stringify(record), SERENITY);
const everyFile = () =>
  fs
    .readdirSync(tmp, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes(`${path.sep}data`))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();

test("a record that names a path outside its folders is unreadable and is never carried out", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await recordMove();
  const good = storedRecord();
  const [name, size, time] = good.files.media[0];
  const crafted: [string, object][] = [
    ["a target above the media folder", { ...good, media: { from: good.media.from, to: "../escaped" } }],
    ["a target with a .. part", { ...good, media: { from: good.media.from, to: "YouTube/../../escaped" } }],
    ["an absolute source", { ...good, media: { from: path.join(tmp, "elsewhere"), to: good.media.to } }],
    ["a Windows absolute target", { ...good, media: { from: good.media.from, to: "C:\\\\escaped" } }],
    ["a notes folder above the notes folder", { ...good, notes: { from: "Latest", to: "../notes-escaped" } }],
    ["a NUL in a folder", { ...good, folder: { from: "Latest", to: "Sere\0nity" } }],
    ["an empty folder", { ...good, media: { from: good.media.from, to: "" } }],
    ["a file name that climbs out", { ...good, files: { ...good.files, media: [["../../escaped.m4a", size, time]] } }],
    ["an absolute file name", { ...good, files: { ...good.files, media: [[path.join(tmp, name), size, time]] } }],
    ["a NUL in a file name", { ...good, files: { ...good.files, media: [[`a\0${name}`, size, time]] } }],
    ["another playlist's id", { ...good, playlistId: ANCHOR }],
  ];
  const before = everyFile();
  for (const [what, record] of crafted) {
    store_(record);
    assert.equal(intent.readIntent(SERENITY)?.kind, "unreadable", what);
    assert.deepEqual(
      (await resumeFolderMoves(deps)).map((outcome) => outcome.kind),
      ["unreadable"],
      what,
    );
    assert.equal((await finishFolderMove(deps, SERENITY)).kind, "unreadable", what);
    assert.equal((await finishFolderMoveAsFound(deps, SERENITY, "any")).kind, "unreadable", what);
    assert.equal((await folderMoveReport(deps, SERENITY))?.readable, false, what);
    assert.deepEqual(everyFile(), before, what);
    assert.ok(stoppedMove(SERENITY), what);
  }
  assert.equal(fs.existsSync(path.join(tmp, "escaped")), false);

  store_(good);
  assert.equal(intent.readIntent(SERENITY)?.kind, "readable");
});

test("a record of another version is unreadable, and says which version it is", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await recordMove();
  const good = storedRecord();
  assert.equal(good.version, intent.RECORD_VERSION);
  for (const version of [good.version + 1, good.version - 1, "4", undefined]) {
    store_({ ...good, version });
    const read = intent.readIntent(SERENITY);
    assert.equal(read?.kind, "unreadable", String(version));
    assert.match(read?.error ?? "", /written by another version of SubSmelt \(record version /);
  }
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "forgotten", "its rows still name files on disk");
});

test("a playlist folder that is a link is refused by the dry run and by the move", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const real = path.join(tmp, "really-here");
  fs.renameSync(path.join(YOUTUBE, "Latest"), real);
  fs.symlinkSync(real, path.join(YOUTUBE, "Latest"));
  try {
    const plan = await planFolderMove(deps, SERENITY, "Serenity");
    assert.deepEqual(
      plan.refusals.find((refusal) => refusal.code === "symlink"),
      { code: "symlink", path: "YouTube/Latest" },
    );
    assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "refused");
    assert.equal(fs.readdirSync(real).length, 4, "nothing behind the link was moved");
    assert.equal(stoppedMove(SERENITY), null);
  } finally {
    fs.rmSync(path.join(YOUTUBE, "Latest"));
    fs.rmSync(real, { recursive: true });
  }
});

test("a link among a playlist's files, or where its new folder would be, is refused by name", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  const elsewhere = path.join(tmp, "elsewhere.srt");
  fs.writeFileSync(elsewhere, "kept elsewhere");
  const link = path.join(YOUTUBE, "Latest", "Talk serenity001 [serenity001].de.srt");
  fs.symlinkSync(elsewhere, link);
  const refused = await moveFolder(deps, SERENITY, "Serenity");
  assert.deepEqual(refused.kind === "refused" && refused.plan.refusal, {
    code: "symlink",
    path: "YouTube/Latest/Talk serenity001 [serenity001].de.srt",
  });
  assert.ok(fs.existsSync(video!.media));
  fs.rmSync(link);

  fs.symlinkSync(tmp, path.join(YOUTUBE, "Serenity"));
  const target = await planFolderMove(deps, SERENITY, "Serenity");
  assert.ok(target.refusals.some((refusal) => refusal.code === "symlink" && refusal.path === "YouTube/Serenity"));
  fs.rmSync(path.join(YOUTUBE, "Serenity"));
  fs.rmSync(elsewhere);
});

test("one stuck move keeps its own folders and no other playlist from moving", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Anchor", ["anchor00001"]);
  savePlaylist({ id: TIDE, title: "Latest", youtubeTitle: "Latest", ...defaultPlaylistFields("Tide") });
  await recordMove();
  fs.rmSync(path.join(YOUTUBE, "Latest", "Talk serenity001 [serenity001].m4a"));
  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "failed");

  for (const [folder, code] of [
    ["Serenity", "folder_reserved"],
    ["Latest", "folder_reserved"],
    ["serenity", "folder_reserved"],
  ] as const)
    assert.ok(
      (await planFolderMove(deps, ANCHOR, folder)).refusals.some((refusal) => refusal.code === code),
      folder,
    );
  const reserved = (await planFolderMove(deps, ANCHOR, "Serenity")).refusals.find((r) => r.code === "folder_reserved");
  assert.equal(reserved?.code === "folder_reserved" && reserved.playlist.id, SERENITY);
  assert.equal((await planFolderMove(deps, SERENITY, "Elsewhere")).refusal?.code, "move_pending");

  assert.equal((await moveFolder(deps, ANCHOR, "AnKor")).kind, "moved");
  assert.equal(findPlaylist(ANCHOR)?.folder, "AnKor");
  assert.ok(stoppedMove(SERENITY), "the stuck move is still there");

  // A second playlist can be stuck at the same time, each with its own record.
  await recordMove(ANCHOR, "Anchor again");
  fs.rmSync(path.join(YOUTUBE, "AnKor", "Talk anchor00001 [anchor00001].m4a"));
  assert.deepEqual(
    (await resumeFolderMoves(deps)).map((outcome) => outcome.kind),
    ["failed", "failed"],
  );
  assert.deepEqual(
    intent
      .pendingMoves()
      .map((pending) => pending.playlistId)
      .sort(),
    [ANCHOR, SERENITY].sort(),
  );
  assert.equal((await forgetFolderMove(deps, ANCHOR)).kind, "forgotten");
  assert.ok(stoppedMove(SERENITY));
  assert.equal(stoppedMove(ANCHOR), null);
});

test("a list of moves runs one at a time, stops at the first that does not finish, and reports each", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Anchor", ["anchor00001"]);
  savePlaylist({ id: TIDE, title: "Latest", youtubeTitle: "Latest", ...defaultPlaylistFields("Tide") });
  fs.mkdirSync(path.join(YOUTUBE, "Taken"));
  fs.writeFileSync(path.join(YOUTUBE, "Taken", "a file.txt"), "in the way");

  const report = await moveFolders(deps, [
    { playlistId: SERENITY, folder: "Sereniti" },
    { playlistId: ANCHOR, folder: "Taken" },
    { playlistId: TIDE, folder: "Tide talks" },
  ]);

  assert.deepEqual(
    [report.finished, report.refusal, report.moves.map((move) => move.state)],
    [false, null, ["moved", "refused", "not_run"]],
  );
  const refused = report.moves[1];
  assert.equal(
    refused?.state === "refused" && refused.outcome.kind === "refused" && refused.outcome.plan.refusal?.code,
    "target_exists",
  );
  assert.deepEqual(
    [findPlaylist(SERENITY)?.folder, findPlaylist(ANCHOR)?.folder, findPlaylist(TIDE)?.folder],
    ["Sereniti", "Anchor", "Tide"],
  );

  const again = await moveFolders(deps, [
    { playlistId: ANCHOR, folder: "AnKor" },
    { playlistId: "PLnotfollowed0001", folder: "Nowhere" },
    { playlistId: TIDE, folder: "Tide talks" },
  ]);
  assert.deepEqual(
    again.moves.map((move) => move.state),
    ["moved", "error", "not_run"],
  );
  assert.equal((await moveFolders(deps, [{ playlistId: TIDE, folder: "Tide talks" }])).finished, true);
  assert.deepEqual(await moveFolders(deps, []), { refusal: null, moves: [], finished: true });
});

test("no move of a list starts while the download or notes folder is empty, as an unmounted volume is", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const proposed = [{ playlistId: SERENITY, folder: "Sereniti" }];
  for (const [root, tree] of [
    [YOUTUBE, "media"],
    [NOTES, "notes"],
  ] as const) {
    const away = `${root}-away`;
    fs.renameSync(root, away);
    fs.mkdirSync(root);
    try {
      const report = await moveFolders(deps, proposed);
      assert.equal(report.refusal?.code === "volume_away" && report.refusal.tree, tree);
      assert.deepEqual([report.finished, report.moves.map((move) => move.state)], [false, ["not_run"]]);
    } finally {
      fs.rmdirSync(root);
      fs.renameSync(away, root);
    }
  }
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.equal(stoppedMove(SERENITY), null);
  assert.equal(store.getVideo("serenity001")?.media_path, "YouTube/Latest/Talk serenity001 [serenity001].m4a");
});
