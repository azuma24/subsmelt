import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ANCHOR, deps, everyFile, follow, intent, MEDIA, SERENITY, store, tmp } from "./folder-move.fixtures.js";

const { findPlaylist } = await import("../playlists.js");
const { DiskFault, dropName, makeFolder, NotOneFile, PathTaken, renameOntoFree } = await import("./disk.js");
const { finishFolderMove, folderMoveReport, forgetFolderMove, resumeFolderMoves } = await import("./index.js");
const { buildMove, rootsOf } = await import("./plan.js");
const { moveForward, viewOf } = await import("./steps.js");

const YOUTUBE = path.join(MEDIA, "YouTube");
const LATEST = path.join(YOUTUBE, "Latest");
const SERENITY_DIR = path.join(YOUTUBE, "Serenity");
const OUTSIDE = path.join(tmp, "outside");
const roots = rootsOf(store);

async function recordMove() {
  const { move, plan } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move, JSON.stringify(plan.refusals));
  intent.writeIntent(move);
  return move;
}

const outside = () => {
  fs.mkdirSync(OUTSIDE, { recursive: true });
  return OUTSIDE;
};
const filesOutside = () => everyFile().filter(([file]) => file.startsWith("outside"));

test("a link put where the new folder goes, after the move was recorded, stops the move and nothing passes through it", async (t) => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  await recordMove();
  fs.symlinkSync(outside(), SERENITY_DIR);
  t.after(() => fs.rmSync(OUTSIDE, { recursive: true, force: true }));
  const before = everyFile();

  const [resumed] = await resumeFolderMoves(deps);
  assert.ok(resumed?.kind === "failed");
  assert.deepEqual(resumed.failure, { state: "pending", path: "YouTube/Serenity", cause: { code: "link" } });
  assert.deepEqual(filesOutside(), [], "no file left the media folder");
  assert.deepEqual(everyFile(), before);

  const report = await folderMoveReport(deps, SERENITY);
  assert.deepEqual(
    [report?.blocked, report?.files, report?.forget.allowed],
    [{ code: "symlink", path: "YouTube/Serenity" }, null, false],
    "the report names the link and counts no file as missing",
  );
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "unresolved");

  fs.rmSync(SERENITY_DIR);
  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "moved");
});

test("a link that turns up at the new folder between the reading and the first rename takes no file", async (t) => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const move = await recordMove();
  const view = await viewOf(move, roots);
  fs.symlinkSync(outside(), SERENITY_DIR);
  t.after(() => fs.rmSync(OUTSIDE, { recursive: true, force: true }));

  const failure = await moveForward(move, view, roots, () => undefined);

  assert.deepEqual(failure, { path: "YouTube/Serenity", cause: { code: "link" } });
  assert.deepEqual(filesOutside(), []);
  assert.equal(fs.readdirSync(LATEST).filter((name) => name.includes("[serenity001]")).length, 4);
});

test("a whole folder is not renamed to below a link that took its parent's place", async (t) => {
  follow(SERENITY, "Sub/Latest", ["serenity001"]);
  const move = (await buildMove(deps, findPlaylist(SERENITY)!, "Serenity")).move;
  assert.ok(move);
  intent.writeIntent(move);
  const view = await viewOf(move, roots);
  const sub = path.join(YOUTUBE, "Sub");
  fs.renameSync(sub, path.join(YOUTUBE, "Sub-real"));
  fs.symlinkSync(outside(), sub);
  t.after(() => fs.rmSync(OUTSIDE, { recursive: true, force: true }));

  const failure = await moveForward(move, view, roots, () => undefined);

  assert.deepEqual(failure, { path: "YouTube/Sub", cause: { code: "link" } });
  assert.deepEqual(filesOutside(), []);
});

test("a folder is made only where no link is on the way, and as the rest of SubSmelt makes folders on a share", async (t) => {
  fs.mkdirSync(YOUTUBE, { recursive: true });
  fs.symlinkSync(outside(), path.join(YOUTUBE, "Linked"));
  t.after(() => fs.rmSync(OUTSIDE, { recursive: true, force: true }));
  await assert.rejects(
    makeFolder(MEDIA, path.join(YOUTUBE, "Linked", "Deep", "Deeper")),
    (error) => error instanceof DiskFault && error.kind === "link" && error.path === path.join(YOUTUBE, "Linked"),
  );
  assert.deepEqual(fs.readdirSync(OUTSIDE), [], "nothing was made behind the link");

  const umask = process.umask(0o077);
  t.after(() => process.umask(umask));
  const made = path.join(YOUTUBE, "Made", "Deep");
  await makeFolder(MEDIA, made);
  assert.equal(fs.statSync(made).mode & 0o070, 0o070, "the group of a share can write into it, whatever the umask");
});

test("on a disk without links a file moves by rename, and only onto a path that was read as free", async (t) => {
  const link = fs.promises.link;
  let asked = 0;
  fs.promises.link = (async (from: fs.PathLike) => {
    asked++;
    throw Object.assign(new Error(`ENOTSUP: operation not supported, link '${String(from)}'`), { code: "ENOTSUP" });
  }) as typeof link;
  t.after(() => {
    fs.promises.link = link;
  });
  fs.mkdirSync(LATEST, { recursive: true });
  const from = path.join(LATEST, "from.srt");
  const to = path.join(LATEST, "to.srt");
  fs.writeFileSync(from, "moving");
  for (const make of [
    () => fs.writeFileSync(to, "already here"),
    () => fs.mkdirSync(to),
    () => fs.symlinkSync(path.join(LATEST, "nowhere"), to),
  ]) {
    make();
    await assert.rejects(renameOntoFree(from, to), PathTaken);
    assert.equal(fs.readFileSync(from, "utf8"), "moving");
    assert.ok(fs.lstatSync(to), "what held the path still holds it");
    fs.rmSync(to, { recursive: true });
  }
  await renameOntoFree(from, to);
  assert.deepEqual([fs.existsSync(from), fs.readFileSync(to, "utf8"), asked], [false, "moving", 4]);

  // A path that cannot be read is not a free one: the rename is not tried.
  fs.writeFileSync(from, "moving again");
  const lstat = fs.promises.lstat;
  fs.promises.lstat = (async (file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file) === path.join(LATEST, "unread.srt"))
      throw Object.assign(new Error("EIO: i/o error, lstat"), { code: "EIO" });
    return Reflect.apply(lstat, fs.promises, [file, ...rest]);
  }) as typeof lstat;
  t.after(() => {
    fs.promises.lstat = lstat;
  });
  await assert.rejects(renameOntoFree(from, path.join(LATEST, "unread.srt")), DiskFault);
  assert.equal(fs.readFileSync(from, "utf8"), "moving again");
});

test("an old name is taken away only from one file under both names", async (t) => {
  fs.mkdirSync(LATEST, { recursive: true });
  const kept = path.join(LATEST, "kept.srt");
  const other = path.join(LATEST, "other.srt");
  fs.writeFileSync(kept, "the file");
  fs.writeFileSync(other, "another file of the same look");
  await assert.rejects(dropName(other, kept), NotOneFile);
  assert.equal(fs.readFileSync(other, "utf8"), "another file of the same look");

  const second = path.join(LATEST, "second-name.srt");
  fs.linkSync(kept, second);
  await dropName(second, kept);
  assert.deepEqual([fs.existsSync(second), fs.readFileSync(kept, "utf8")], [false, "the file"]);

  // Two files whose numbers differ only past what a JavaScript number tells apart are still two files.
  const lstat = fs.promises.lstat;
  const numbered = new Map([
    [kept, 2n ** 53n],
    [other, 2n ** 53n + 1n],
  ]);
  fs.promises.lstat = (async (file: fs.PathLike, options?: fs.StatOptions) => {
    const stat = await lstat(file, { bigint: true });
    const ino = numbered.get(String(file));
    if (ino === undefined) return lstat(file, options);
    return options?.bigint ? Object.assign(stat, { ino }) : Object.assign(await lstat(file), { ino: Number(ino) });
  }) as typeof lstat;
  t.after(() => {
    fs.promises.lstat = lstat;
  });
  await assert.rejects(dropName(other, kept), NotOneFile);
  assert.ok(fs.existsSync(other));
});
