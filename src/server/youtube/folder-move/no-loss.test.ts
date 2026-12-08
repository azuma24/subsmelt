import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ANCHOR, deps, follow, intent, MEDIA, NOTES, ORIGINALS, SERENITY, store } from "./folder-move.fixtures.js";

const { findPlaylist } = await import("../playlists.js");
const { finishFolderMove, forgetFolderMove, moveFolder, resumeFolderMoves, stoppedMove } = await import("./index.js");
/** A start with one stopped move: what became of it, or null when none waited. */
const resumeFolderMove = async (given: typeof deps) => (await resumeFolderMoves(given))[0] ?? null;
import type { ManifestEntry } from "./manifest.js";

const { diskPath, PathTaken, pruneEmpty, renameOntoFree } = await import("./disk.js");
const { buildMove, rootsOf } = await import("./plan.js");

const LATEST = path.join(MEDIA, "YouTube", "Latest");
const SERENITY_DIR = path.join(MEDIA, "YouTube", "Serenity");
const roots = rootsOf(store);
const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(3, "0")}`);

/** The text of every file under the three roots: a file that was replaced or deleted takes its text with it. */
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

/** A recorded move of Latest to Serenity, killed after the renames of the files whose names are given. */
async function killedAfterMoving(...names: string[]) {
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  for (const name of names) {
    const entry: ManifestEntry | undefined = move.entries.find(
      (listed) => listed.tree === "media" && listed.from.endsWith(name),
    );
    assert.ok(entry, name);
    fs.mkdirSync(path.dirname(diskPath(roots, entry.tree, entry.to)), { recursive: true });
    fs.renameSync(diskPath(roots, entry.tree, entry.from), diskPath(roots, entry.tree, entry.to));
  }
  return move;
}

test("putting files back never replaces a newer file that took a moved file's old name", async () => {
  follow(SERENITY, "Latest", ids("serenity", 2));
  follow(ANCHOR, "Latest", ["anchor00001"]);
  await killedAfterMoving("[serenity001].fr.srt");
  const fresh = path.join(LATEST, "Talk serenity001 [serenity001].fr.srt");
  fs.writeFileSync(fresh, "a fresh translation written after the move was killed");
  // Something that is not a file sits where a file that has not moved would go.
  fs.mkdirSync(path.join(SERENITY_DIR, "Talk serenity002 [serenity002].m4a"));
  const before = everyText();

  const resumed = await resumeFolderMove(deps);

  assert.equal(resumed?.kind === "failed" && resumed.failure.state, "pending");
  assert.equal(fs.readFileSync(fresh, "utf8"), "a fresh translation written after the move was killed");
  assert.deepEqual(everyText(), before, "no file's text is gone");
  assert.ok(stoppedMove(SERENITY), "the record is kept");
});

test("a newer file at a moved file's old name stops Finish move instead of being left behind", async () => {
  follow(SERENITY, "Latest", ids("serenity", 2));
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const move = await killedAfterMoving();
  for (const entry of move.entries) {
    fs.mkdirSync(path.dirname(diskPath(roots, entry.tree, entry.to)), { recursive: true });
    fs.renameSync(diskPath(roots, entry.tree, entry.from), diskPath(roots, entry.tree, entry.to));
  }
  const edited = path.join(LATEST, "Talk serenity001 [serenity001].en.srt");
  fs.writeFileSync(edited, "an edit saved at the old name while the move was stopped");

  const finished = await finishFolderMove(deps, SERENITY);

  assert.equal(finished.kind === "failed" && finished.failure.state, "pending");
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.ok(stoppedMove(SERENITY));
});

test("Forget this move is refused while a file the move listed sits in the new folder, whatever took its old name", async () => {
  follow(SERENITY, "Latest", ids("serenity", 2));
  follow(ANCHOR, "Latest", ["anchor00001"]);
  await killedAfterMoving("[serenity001].en.srt");
  fs.writeFileSync(path.join(LATEST, "Talk serenity001 [serenity001].en.srt"), "a regenerated transcript, different");
  fs.writeFileSync(path.join(LATEST, "Talk serenity002 [serenity002].fr.srt"), "translated again in place, longer");

  const forgotten = await forgetFolderMove(deps, SERENITY);

  assert.equal(forgotten.kind, "unresolved");
  assert.ok(stoppedMove(SERENITY), "the record is kept");
  assert.ok(fs.existsSync(path.join(SERENITY_DIR, "Talk serenity001 [serenity001].en.srt")));
});

test("a rename never lands on a path something holds: a file, a folder or a link", async () => {
  fs.mkdirSync(LATEST, { recursive: true });
  const from = path.join(LATEST, "from.srt");
  for (const make of [
    (to: string) => fs.writeFileSync(to, "already here"),
    (to: string) => fs.mkdirSync(to),
    (to: string) => fs.symlinkSync(from, to),
  ]) {
    fs.writeFileSync(from, "moving");
    const to = path.join(LATEST, "to.srt");
    make(to);
    await assert.rejects(renameOntoFree(from, to), PathTaken);
    assert.equal(fs.readFileSync(from, "utf8"), "moving");
    fs.rmSync(to, { recursive: true });
  }
  await renameOntoFree(from, path.join(LATEST, "to.srt"));
  assert.equal(fs.readFileSync(path.join(LATEST, "to.srt"), "utf8"), "moving");
});

test("a file that turns up where a file is about to go stops the move with both files kept", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const arriving = path.join(SERENITY_DIR, path.basename(video!.translation));
  const link = fs.promises.link;
  // Another program writes the file after the move read the disk and before it moves this one.
  fs.promises.link = async (from, to) => {
    if (to === arriving) fs.writeFileSync(arriving, "written by another program");
    return link(from, to);
  };
  try {
    const outcome = await moveFolder(deps, SERENITY, "Serenity");
    assert.equal(outcome.kind === "failed" && outcome.failure.state, "pending");
  } finally {
    fs.promises.link = link;
  }
  assert.equal(fs.readFileSync(arriving, "utf8"), "written by another program");
  assert.equal(fs.readFileSync(video!.translation, "utf8"), "serenity001");
  assert.ok(stoppedMove(SERENITY));
});

test("a move of a file that reports success without moving it is caught by the reading after it", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const { link, unlink } = fs.promises;
  fs.promises.link = async (from, to) => (from === video!.media ? undefined : link(from, to));
  fs.promises.unlink = async (file) => (file === video!.media ? undefined : unlink(file));
  try {
    const outcome = await moveFolder(deps, SERENITY, "Serenity");
    assert.equal(outcome.kind === "failed" && outcome.failure.state, "pending");
  } finally {
    Object.assign(fs.promises, { link, unlink });
  }
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest", "no record names the new folder");
  assert.ok(stoppedMove(SERENITY));
});

test("emptied folders are removed without following a link or leaving the root", async () => {
  const outside = path.join(MEDIA, "..", "outside-the-root");
  fs.mkdirSync(path.join(outside, "empty"), { recursive: true });
  fs.mkdirSync(path.join(LATEST, "empty", "deeper"), { recursive: true });
  fs.symlinkSync(outside, path.join(LATEST, "link"));
  try {
    await pruneEmpty(MEDIA, path.join(LATEST, "link"));
    await pruneEmpty(MEDIA, outside);
    await pruneEmpty(MEDIA, MEDIA);
    assert.ok(fs.existsSync(path.join(outside, "empty")), "nothing outside the root is removed");
    await pruneEmpty(MEDIA, LATEST);
    assert.deepEqual(fs.readdirSync(LATEST), ["link"], "the empty folders go, the link stays");
    assert.ok(fs.existsSync(path.join(outside, "empty")));
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a move killed between giving a file its new name and taking its old one away is finished by the next start", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  await killedAfterMoving("[serenity001].en.srt");
  fs.mkdirSync(SERENITY_DIR, { recursive: true });
  fs.linkSync(video!.media, path.join(SERENITY_DIR, path.basename(video!.media)));
  const before = everyText();

  assert.equal((await resumeFolderMoves(deps))[0]?.kind, "moved");

  assert.equal(fs.existsSync(video!.media), false, "the old name is gone");
  assert.equal(fs.statSync(path.join(SERENITY_DIR, path.basename(video!.media))).nlink, 1);
  assert.deepEqual([...everyText(), "serenity001"].sort(), before, "only the second name of one file went");
  assert.equal(stoppedMove(SERENITY), null);
});
