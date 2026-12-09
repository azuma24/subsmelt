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
  MEDIA,
  NOTES,
  ORIGINALS,
  SERENITY,
  store,
  videoRow,
} from "./folder-move.fixtures.js";
import type { ManifestEntry } from "./manifest.js";

const { missingOutputs } = await import("../worker.js");
const { findPlaylist } = await import("../playlists.js");
const { finishFolderMove, finishFolderMoveAsFound, folderMoveReport, resumeFolderMoves, stoppedMove } = await import(
  "./index.js"
);
const { diskPath } = await import("./disk.js");
const { buildMove, rootsOf } = await import("./plan.js");

const LATEST = path.join(MEDIA, "YouTube", "Latest");
const SERENITY_DIR = path.join(MEDIA, "YouTube", "Serenity");
const roots = rootsOf(store);
const name = (videoId: string, ext: string) => `Talk ${videoId} [${videoId}].${ext}`;

const everyText = () =>
  [MEDIA, NOTES, ORIGINALS]
    .flatMap((root) =>
      fs.existsSync(root)
        ? fs
            .readdirSync(root, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
        : [],
    )
    .sort();

const moveByHand = (entry: ManifestEntry) => {
  fs.mkdirSync(path.dirname(diskPath(roots, entry.tree, entry.to)), { recursive: true });
  fs.renameSync(diskPath(roots, entry.tree, entry.from), diskPath(roots, entry.tree, entry.to));
};

async function halfMoved() {
  follow(SERENITY, "Latest", ["serenity001", "serenity002", "serenity003"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  for (const entry of move.entries) if (entry.from.includes("serenity001")) moveByHand(entry);
  return move;
}

const report = async () => (await folderMoveReport(deps, SERENITY))!;
const row = (videoId: string) => store.getVideo(videoId)!;

test("Finish with what is there moves what is left, keeps changed files, and leaves gone files gone", async () => {
  await halfMoved();
  const changedThere = path.join(SERENITY_DIR, name("serenity001", "fr.srt"));
  const changedHere = path.join(LATEST, name("serenity002", "en.srt"));
  fs.writeFileSync(changedThere, "translated again after it had moved");
  fs.writeFileSync(changedHere, "corrected before it had moved, and longer");
  fs.rmSync(path.join(LATEST, name("serenity003", "m4a")));
  const before = everyText();

  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "failed", "Finish move stops on a changed file");
  const plan = (await report()).asFound!;
  assert.deepEqual(
    [plan.move.count, plan.changed.count, plan.missing.count, plan.competing.count, plan.refusal],
    [8, 2, 1, 0, null],
  );
  assert.deepEqual(plan.changed.names, [
    `YouTube/Serenity/${name("serenity001", "fr.srt")}`,
    `YouTube/Latest/${name("serenity002", "en.srt")}`,
  ]);
  assert.deepEqual(plan.missing.names, [`YouTube/Latest/${name("serenity003", "m4a")}`]);

  const outcome = await finishFolderMoveAsFound(deps, SERENITY, plan.token);

  assert.equal(outcome.kind, "moved");
  assert.deepEqual(everyText(), before, "no file's text is gone");
  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity");
  assert.equal(stoppedMove(SERENITY), null);
  assert.equal(fs.readFileSync(changedThere, "utf8"), "translated again after it had moved");
  assert.equal(
    fs.readFileSync(path.join(SERENITY_DIR, name("serenity002", "en.srt")), "utf8"),
    "corrected before it had moved, and longer",
  );
  for (const videoId of ["serenity001", "serenity002"])
    assert.ok(fs.existsSync(path.join(MEDIA, videoRow(videoId).media_path)), `${videoId} resolves`);
  assert.equal(videoRow("serenity003").media_path, `YouTube/Serenity/${name("serenity003", "m4a")}`);
  assert.equal(missingOutputs(row("serenity003"))?.media, true, "its video shows Files missing");
  assert.equal(missingOutputs(row("serenity001")), null);
  assert.deepEqual(
    fs.readdirSync(LATEST).filter((file) => file.includes("serenity")),
    [],
  );
  assert.ok(fs.existsSync(path.join(LATEST, name("anchor00001", "m4a"))), "the other playlist's files stay");
});

test("Finish with what is there does nothing while two files hold one name, and names them", async () => {
  await halfMoved();
  const shadow = path.join(LATEST, name("serenity001", "en.srt"));
  fs.writeFileSync(shadow, "a newer transcript at the old name");
  fs.mkdirSync(path.join(SERENITY_DIR, name("serenity002", "m4a")));
  const before = everyText();
  const plan = (await report()).asFound!;
  assert.deepEqual(plan.competing, {
    count: 2,
    names: [`YouTube/Serenity/${name("serenity001", "en.srt")}`, `YouTube/Latest/${name("serenity002", "m4a")}`],
  });

  const outcome = await finishFolderMoveAsFound(deps, SERENITY, plan.token);

  assert.equal(outcome.kind, "competing");
  assert.deepEqual(everyText(), before);
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.ok(fs.existsSync(path.join(LATEST, name("serenity002", "en.srt"))), "nothing was moved");
  assert.ok(stoppedMove(SERENITY));
});

test("Finish with what is there runs only on the reading of the disk that was confirmed", async () => {
  await halfMoved();
  const plan = (await report()).asFound!;
  fs.rmSync(path.join(LATEST, name("serenity002", "info.json")));

  const stale = await finishFolderMoveAsFound(deps, SERENITY, plan.token);
  assert.equal(stale.kind, "changed");
  assert.equal(stale.kind === "changed" && stale.report.asFound?.missing.count, 1);
  assert.equal((await finishFolderMoveAsFound(deps, SERENITY, undefined)).kind, "changed");
  assert.ok(fs.existsSync(path.join(LATEST, name("serenity002", "m4a"))), "nothing was moved");
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");

  const fresh = stale.kind === "changed" ? stale.report.asFound!.token : "";
  assert.equal((await finishFolderMoveAsFound(deps, SERENITY, fresh)).kind, "moved");
});

test("Finish with what is there, cut short at any rename, is finished by confirming again and changes nothing a third time", async () => {
  for (let moved = 0; ; moved++) {
    const move = await halfMoved();
    fs.writeFileSync(path.join(LATEST, name("serenity002", "en.srt")), "corrected before it had moved, and longer");
    fs.rmSync(path.join(LATEST, name("serenity003", "m4a")));
    const left = move.entries.filter((entry) => fs.existsSync(diskPath(roots, entry.tree, entry.from)));
    if (moved > left.length) {
      db.prepare("DELETE FROM youtube_folder_moves").run();
      break;
    }
    for (const entry of left.slice(0, moved)) moveByHand(entry);
    const before = everyText();
    const at = `after ${moved} of ${left.length} renames`;

    const restarted = await resumeFolderMoves(deps);
    assert.equal(restarted[0]?.kind, "failed", `${at}: a start does not finish it without the person`);
    assert.equal(findPlaylist(SERENITY)?.folder, "Latest", at);
    const outcome = await finishFolderMoveAsFound(deps, SERENITY, (await report()).asFound!.token);
    assert.equal(outcome.kind, "moved", at);
    assert.deepEqual(everyText(), before, at);
    assert.equal(findPlaylist(SERENITY)?.folder, "Serenity", at);
    assert.equal((await finishFolderMoveAsFound(deps, SERENITY, "any")).kind, "none", at);
    assert.deepEqual(await resumeFolderMoves(deps), [], at);

    for (const table of ["jobs", "llm_usage", "youtube_note_changes", "youtube_videos"])
      db.prepare(`DELETE FROM ${table}`).run();
    for (const dir of [MEDIA, NOTES]) fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(NOTES, { recursive: true });
  }
});

test("a move whose records were already rewritten is finished with what is there without rewriting them again", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  for (const entry of move.entries) moveByHand(entry);
  assert.equal((await resumeFolderMoves(deps))[0]?.kind, "moved");
  intent.writeIntent({ ...move, entries: move.entries });
  db.prepare("UPDATE youtube_folder_moves SET phase = 'committed'").run();
  fs.rmSync(path.join(SERENITY_DIR, name("serenity001", "fr.srt")));
  const job = jobRow(video!.jobId);

  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "failed");
  assert.equal((await finishFolderMoveAsFound(deps, SERENITY, (await report()).asFound!.token)).kind, "moved");
  assert.deepEqual(jobRow(video!.jobId), job);
  assert.equal(stoppedMove(SERENITY), null);
});

test("Finish with what is there is refused while the download folder is empty, as an unmounted volume is", async () => {
  await halfMoved();
  const token = (await report()).asFound!.token;
  fs.renameSync(path.join(MEDIA, "YouTube"), path.join(MEDIA, "..", "youtube-away"));
  fs.mkdirSync(path.join(MEDIA, "YouTube"));
  try {
    assert.equal((await report()).asFound?.refusal?.code, "volume_away");
    const outcome = await finishFolderMoveAsFound(deps, SERENITY, token);
    assert.equal(outcome.kind === "refused" && outcome.refusal.code, "volume_away");
    assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  } finally {
    fs.rmdirSync(path.join(MEDIA, "YouTube"));
    fs.renameSync(path.join(MEDIA, "..", "youtube-away"), path.join(MEDIA, "YouTube"));
  }
});

test("a list of files names the first twenty and counts the rest", async () => {
  follow(
    SERENITY,
    "Latest",
    Array.from({ length: 30 }, (_, i) => `serenity${String(i).padStart(3, "0")}`),
  );
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  for (const entry of move.entries) if (entry.from.endsWith(".m4a")) fs.rmSync(diskPath(roots, entry.tree, entry.from));
  const { stoppedBy, asFound } = await report();
  assert.deepEqual(
    [stoppedBy[0]?.state, stoppedBy[0]?.files.count, stoppedBy[0]?.files.names.length],
    ["missing", 30, 20],
  );
  assert.deepEqual([asFound?.missing.count, asFound?.missing.names.length], [30, 20]);
});

test("Finish with what is there rewrites no record when a file it moved is still at its old path afterwards", async () => {
  await halfMoved();
  fs.rmSync(path.join(LATEST, name("serenity003", "m4a")));
  const stuck = path.join(LATEST, name("serenity002", "m4a"));
  const { link, unlink } = fs.promises;
  fs.promises.link = async (from, to) => (from === stuck ? undefined : link(from, to));
  fs.promises.unlink = async (file) => (file === stuck ? undefined : unlink(file));
  try {
    const outcome = await finishFolderMoveAsFound(deps, SERENITY, (await report()).asFound!.token);
    assert.equal(outcome.kind === "failed" && outcome.failure.state, "pending");
  } finally {
    Object.assign(fs.promises, { link, unlink });
  }
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.equal(videoRow("serenity002").media_path, `YouTube/Latest/${name("serenity002", "m4a")}`);
  assert.ok(stoppedMove(SERENITY));
});

test("Finish with what is there, killed between giving a changed file its new name and taking its old one away, finishes when confirmed again", async () => {
  await halfMoved();
  const changed = path.join(LATEST, name("serenity002", "en.srt"));
  const there = path.join(SERENITY_DIR, name("serenity002", "en.srt"));
  fs.writeFileSync(changed, "corrected before it had moved, and longer");
  fs.linkSync(changed, there);
  const before = everyText();

  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "failed", "a changed file still stops Finish move");
  const found = await report();
  assert.deepEqual([found.asFound?.competing.count, found.asFound?.changed.count], [0, 1]);
  assert.deepEqual(found.stoppedBy, [
    { state: "changed_old", files: { count: 1, names: [`YouTube/Latest/${name("serenity002", "en.srt")}`] } },
  ]);
  assert.equal(found.forget.allowed, false);

  assert.equal((await finishFolderMoveAsFound(deps, SERENITY, found.asFound!.token)).kind, "moved");
  assert.equal(fs.existsSync(changed), false);
  assert.equal(fs.statSync(there).nlink, 1);
  assert.deepEqual([...everyText(), "corrected before it had moved, and longer"].sort(), before);
});
