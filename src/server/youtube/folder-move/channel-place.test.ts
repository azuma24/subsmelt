import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
  config,
  db,
  deps,
  everyFile,
  follow,
  intent,
  jobRow,
  listing,
  MEDIA,
  NOTES,
  ORIGINALS,
  SERENITY,
  videoRow,
} from "./folder-move.fixtures.js";

const { findPlaylist } = await import("../playlists.js");
const { finishFolderMove, moveFolder, planFolderMove, resumeFolderMoves } = await import("./index.js");
const { folderMoveHolding } = await import("../../folder-move-lock.js");
const { buildMove } = await import("./plan.js");

const YOUTUBE = path.join(MEDIA, "YouTube");
const under = (root: string, ...parts: string[]) => path.join(root, ...parts);
const place = (channel: string, name: string) => ({ channel, name });
const ruleSets = () => JSON.parse(config.getSetting("correction_rule_sets") || "[]") as { paths: string[] }[];

test("a playlist folder is placed under its channel, with its notes, backups and every stored path", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  fs.mkdirSync(under(ORIGINALS, "YouTube", "Latest"), { recursive: true });
  fs.writeFileSync(under(ORIGINALS, "YouTube", "Latest", path.basename(video.transcript)), "original");

  const outcome = await moveFolder(deps, SERENITY, place("Serenity", "Latest"));

  assert.equal(outcome.kind, "moved", JSON.stringify(outcome));
  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity/Latest");
  assert.equal(listing(under(YOUTUBE, "Latest")), null);
  assert.equal(listing(under(NOTES, "Latest")), null);
  const moved = (file: string) => file.replace(`${path.sep}Latest${path.sep}`, `${path.sep}Serenity/Latest${path.sep}`);
  for (const file of [video.media, video.transcript, video.translation, video.note])
    assert.ok(fs.existsSync(moved(file)), file);
  assert.ok(fs.existsSync(under(ORIGINALS, "YouTube", "Serenity", "Latest", path.basename(video.transcript))));
  assert.equal(videoRow("serenity001").media_path, "YouTube/Serenity/Latest/Talk serenity001 [serenity001].m4a");
  assert.equal(videoRow("serenity001").note_path, moved(video.note));
  assert.equal(jobRow(video.jobId).srt_path, moved(video.transcript));
  assert.equal(db.prepare("SELECT count(*) FROM youtube_folder_moves").pluck().get(), 0);
});

test("two playlists that share one folder are split into the folders of their two channels", async () => {
  const [serenity] = follow(SERENITY, "Latest", ["serenity001"]);
  const [anchor] = follow(ANCHOR, "Latest", ["anchor00001"]);

  const first = await moveFolder(deps, SERENITY, place("Serenity", "Latest"));
  assert.equal(first.kind, "moved", JSON.stringify(first));
  assert.equal(first.plan.mode, "split");
  assert.ok(fs.existsSync(anchor.media), "the other playlist's file stays until its own move");
  const second = await moveFolder(deps, ANCHOR, place("Anchor", "Latest"));
  assert.equal(second.kind, "moved", JSON.stringify(second));

  assert.deepEqual(listing(under(YOUTUBE, "Serenity", "Latest"))?.length, 4);
  assert.deepEqual(listing(under(YOUTUBE, "Anchor", "Latest"))?.length, 4);
  assert.equal(videoRow("anchor00001").media_path, "YouTube/Anchor/Latest/Talk anchor00001 [anchor00001].m4a");
  assert.ok(!fs.existsSync(serenity.media));
  assert.equal(fs.readFileSync(under(YOUTUBE, "Anchor", "Latest", path.basename(anchor.media)), "utf8"), "anchor00001");
});

test("a folder named like its channel moves into itself file by file, and a second finish changes nothing", async () => {
  const [video] = follow(SERENITY, "Serenity", ["serenity001"]);
  fs.writeFileSync(under(YOUTUBE, "Serenity", "cover.jpg"), "not a download");
  fs.mkdirSync(under(YOUTUBE, "Serenity", "Extras"));
  fs.writeFileSync(under(YOUTUBE, "Serenity", "Extras", "keep.txt"), "kept");
  config.setSetting(
    "correction_rule_sets",
    JSON.stringify([{ id: "r", name: "Serenity", enabled: true, paths: ["YouTube/Serenity"], rules: [] }]),
  );

  const plan = await planFolderMove(deps, SERENITY, place("Serenity", "Videos"));
  assert.equal(plan.mode, "split");
  const outcome = await moveFolder(deps, SERENITY, place("Serenity", "Videos"));

  assert.equal(outcome.kind, "moved", JSON.stringify(outcome));
  assert.deepEqual(listing(under(YOUTUBE, "Serenity")), ["Extras", "Videos", "cover.jpg"]);
  assert.equal(listing(under(YOUTUBE, "Serenity", "Videos"))?.length, 4);
  assert.deepEqual(listing(under(NOTES, "Serenity")), ["Videos"]);
  assert.equal(videoRow("serenity001").media_path, "YouTube/Serenity/Videos/Talk serenity001 [serenity001].m4a");
  assert.equal(jobRow(video.jobId).output_path, under(YOUTUBE, "Serenity", "Videos", path.basename(video.translation)));
  assert.deepEqual(ruleSets()[0]?.paths, ["YouTube/Serenity", "YouTube/Serenity/Videos"]);

  // A crash after the stored paths were rewritten repeats what follows them; nothing may move a second level down.
  const again = await buildMove(deps, { ...findPlaylist(SERENITY)!, folder: "Serenity" }, place("Serenity", "Videos"));
  assert.equal(again.move, null);
  intent.writeIntent({ ...(outcome.kind === "moved" ? shapeOf(outcome.plan) : never()), entries: [] });
  db.prepare("UPDATE youtube_folder_moves SET phase = 'committed'").run();
  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "moved");
  assert.deepEqual(ruleSets()[0]?.paths, ["YouTube/Serenity", "YouTube/Serenity/Videos"]);
  assert.equal(videoRow("serenity001").media_path, "YouTube/Serenity/Videos/Talk serenity001 [serenity001].m4a");
});

const never = (): never => assert.fail("the move did not finish");
function shapeOf(plan: Awaited<ReturnType<typeof planFolderMove>>) {
  return {
    playlistId: plan.playlistId,
    mode: plan.mode,
    folder: plan.folder,
    media: { from: plan.media.from, to: plan.media.to },
    notes: plan.notes && { from: plan.notes.from, to: plan.notes.to },
    split: { media: true, notes: true },
    videoIds: ["serenity001"],
  };
}

test("a channel or playlist part that is no folder name is refused, and nothing leaves the download folder", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const before = everyFile();
  for (const target of [
    place("..", "Latest"),
    place("Serenity", ".."),
    place("Serenity/Deeper", "Latest"),
    place("Serenity", "a/b"),
    place("", "Latest"),
    place("CON", "Latest"),
    place("Serenity", " . "),
  ]) {
    const outcome = await moveFolder(deps, SERENITY, target);
    assert.equal(outcome.kind, "refused", JSON.stringify(target));
    assert.equal(outcome.plan.refusal?.code, "invalid_name", JSON.stringify(target));
  }
  assert.deepEqual(everyFile(), before);
});

test("a channel folder the disk spells differently refuses the move", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  fs.mkdirSync(under(YOUTUBE, "serenity"));
  const before = everyFile();

  const outcome = await moveFolder(deps, SERENITY, place("Serenity", "Latest"));

  assert.equal(outcome.kind, "refused");
  assert.deepEqual(outcome.plan.refusal, { code: "spelled_otherwise", path: "YouTube/serenity" });
  assert.deepEqual(everyFile(), before);
  const exact = await moveFolder(deps, SERENITY, place("serenity", "Latest"));
  assert.equal(exact.kind, "moved", JSON.stringify(exact));
});

test("a folder that would lie above the new one under another spelling refuses the move into itself", async () => {
  follow(SERENITY, "serenity", ["serenity001"]);
  const before = everyFile();

  const outcome = await moveFolder(deps, SERENITY, place("Serenity", "Latest"));

  assert.equal(outcome.kind, "refused");
  assert.deepEqual(outcome.plan.refusal, { code: "spelled_otherwise", path: "YouTube/serenity" });
  assert.deepEqual(everyFile(), before);
  assert.equal((await moveFolder(deps, SERENITY, place("serenity", "Latest"))).kind, "moved");
});

test("a change of case alone is still a rename of the folder itself", async () => {
  follow(SERENITY, "latest", ["serenity001"]);
  const outcome = await moveFolder(deps, SERENITY, "Latest");
  assert.equal(outcome.kind, "moved", JSON.stringify(outcome));
  assert.ok(listing(YOUTUBE)?.includes("Latest"));
});

test("a record crafted at the new depth is unreadable unless it is the playlist's own Channel/Playlist move", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Anchor", ["anchor00001"]);
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, place("Serenity", "Latest"));
  assert.ok(move);
  intent.writeIntent(move);
  assert.equal(intent.readIntent(SERENITY)?.kind, "readable");
  const good = JSON.parse(db.prepare("SELECT move FROM youtube_folder_moves").pluck().get() as string);
  const store = (record: object, target: string) =>
    db.prepare("UPDATE youtube_folder_moves SET move = ?, target = ?").run(JSON.stringify(record), target);
  const to = (folder: string, media = `YouTube/${folder}`, notes = folder) => ({
    ...good,
    folder: { from: "Latest", to: folder },
    media: { from: "YouTube/Latest", to: media },
    notes: { from: "Latest", to: notes },
  });
  const crafted: [string, object, string][] = [
    ["three levels", to("Serenity/Deeper/Latest"), "Serenity/Deeper/Latest"],
    ["a channel part that climbs out", to("../Latest", "Latest", "Latest"), "../Latest"],
    ["a channel part that is a device name", to("CON/Latest"), "CON/Latest"],
    ["a channel part with a dot edge", to(".hidden/Latest"), ".hidden/Latest"],
    ["an untrimmed channel part", to(" Serenity/Latest"), " Serenity/Latest"],
    ["a media folder outside the download folder", to("Serenity/Latest", "Films/Latest"), "Serenity/Latest"],
    [
      "a notes folder that is not the one its names give",
      to("Serenity/Latest", undefined, "Taken/Latest"),
      "Serenity/Latest",
    ],
    [
      "another playlist's folder as the source",
      { ...to("Serenity/Latest"), folder: { from: "Anchor", to: "Serenity/Latest" } },
      "Serenity/Latest",
    ],
    [
      "a move into itself taken whole",
      { ...to("Latest/Inside"), mode: "whole", split: { media: false, notes: false } },
      "Latest/Inside",
    ],
    [
      "a move into itself with whole notes",
      { ...to("Latest/Inside"), mode: "split", split: { media: true, notes: false } },
      "Latest/Inside",
    ],
  ];
  const before = everyFile();
  for (const [what, record, target] of crafted) {
    store(record, target);
    const read = intent.readIntent(SERENITY);
    assert.deepEqual([read?.kind, read?.kind === "unreadable" && read.fault.code], ["unreadable", "folders"], what);
    assert.deepEqual(
      (await resumeFolderMoves(deps)).map((outcome) => outcome.kind),
      ["unreadable"],
      what,
    );
    assert.deepEqual(everyFile(), before, what);
    assert.ok(folderMoveHolding(under(YOUTUBE, "Latest", "Talk serenity001 [serenity001].m4a")), what);
  }
  store(good, "Serenity/Latest");
  assert.deepEqual(
    (await resumeFolderMoves(deps)).map((outcome) => outcome.kind),
    ["moved"],
  );
  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity/Latest");
});
