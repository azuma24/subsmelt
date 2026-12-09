import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
  db,
  deps,
  everyFile,
  follow,
  intent,
  listing,
  MEDIA,
  NOTES,
  SERENITY,
  T0,
  videoRow,
} from "../folder-move/folder-move.fixtures.js";

const channels = await import("../channels.js");
const { defaultPlaylistFields, findPlaylist, savePlaylist } = await import("../playlists.js");
const { folderMoveHolding, folderMoveOfPlaylist } = await import("../../folder-move-lock.js");
const { moveFolder } = await import("../folder-move/index.js");
const { buildMove } = await import("../folder-move/plan.js");
const { keepPlacement, placementReport, resetPlacementReport, startPlacement } = await import("./run.js");
const { placementDryRun } = await import("./dry-run.js");

const YOUTUBE = path.join(MEDIA, "YouTube");
const TIDE = "PLtide0000000001";
const UPLOADS = "UUserenity0000000000000a";
const media = (folder: string, videoId: string) => path.join(YOUTUBE, folder, `Talk ${videoId} [${videoId}].m4a`);

beforeEach(() => {
  db.exec("DELETE FROM youtube_channels; DELETE FROM youtube_playlist_channels");
  resetPlacementReport();
});

function known(id: string, channel: string) {
  channels.learnChannel(id, { channelId: `UC${channel.toLowerCase()}`, channel });
}
const waits = () => placementReport().entries.map((entry) => [entry.playlistId, entry.state, entry.wait?.code ?? null]);
const run = async (options = {}) => {
  const started = startPlacement(deps, options);
  assert.ok(started, "a run is already going");
  await started;
  return placementReport();
};

test("every waiting playlist is moved under its channel once, and a later rename by hand is left alone", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Harbour", ["anchor00001"]);
  known(SERENITY, "Serenity");
  known(ANCHOR, "Anchor");

  const report = await run();

  assert.deepEqual(report, { running: false, refusal: null, moved: ["Latest", "Latest"], entries: [] });
  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity/Latest");
  assert.equal(findPlaylist(ANCHOR)?.folder, "Anchor/Harbour");
  assert.ok(fs.existsSync(media("Serenity/Latest", "serenity001")));
  assert.ok(fs.existsSync(path.join(NOTES, "Anchor", "Harbour", "Talk anchor00001 (anchor00001).md")));
  assert.equal(channels.isPlaced(SERENITY), true);

  assert.equal((await moveFolder(deps, SERENITY, "Renamed by hand")).kind, "moved");
  const before = everyFile();
  assert.deepEqual((await run()).entries, []);
  assert.deepEqual(everyFile(), before);
  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity/Renamed by hand");
});

test("a playlist whose channel is not known waits, and a followed channel is known without a listing", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  savePlaylist({ id: UPLOADS, title: "Serenity", youtubeTitle: "Serenity", ...defaultPlaylistFields("Serenity") });
  db.prepare(
    `INSERT INTO youtube_videos (video_id, playlist_id, title, channel, status, created_at, updated_at)
     VALUES ('upload00001', ?, 'Upload', 'Serenity', 'new', ?, ?)`,
  ).run(UPLOADS, T0, T0);
  const before = everyFile();

  const report = await run();

  assert.deepEqual(waits(), [[SERENITY, "waiting", "channel_unknown"]]);
  assert.deepEqual(report.moved, ["Serenity"]);
  assert.equal(findPlaylist(UPLOADS)?.folder, "Serenity/Videos");
  assert.deepEqual(everyFile(), before);
  assert.equal(channels.isPlaced(SERENITY), false);
});

test("nothing moves while the notes folder or the download folder looks unmounted", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  known(SERENITY, "Serenity");
  fs.rmSync(NOTES, { recursive: true });
  fs.mkdirSync(NOTES);
  const before = everyFile();

  const report = await run();

  assert.deepEqual(report.refusal, { code: "volume_away", tree: "notes", path: NOTES });
  assert.deepEqual(waits(), [[SERENITY, "waiting", "not_run"]]);
  assert.deepEqual(everyFile(), before);
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.equal(folderMoveOfPlaylist(SERENITY), null);
});

test("a playlist whose dry run is not clean waits with the reason, and the others are moved", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Harbour", ["anchor00001"]);
  known(SERENITY, "Serenity");
  known(ANCHOR, "Anchor");
  fs.mkdirSync(path.join(YOUTUBE, "Serenity", "Latest"), { recursive: true });
  fs.writeFileSync(path.join(YOUTUBE, "Serenity", "Latest", "already here.m4a"), "x");

  const report = await run();

  assert.deepEqual(waits(), [[SERENITY, "waiting", "refused"]]);
  const wait = report.entries[0]!.wait;
  assert.deepEqual(wait?.code === "refused" && wait.refusals, [
    { code: "target_exists", path: "YouTube/Serenity/Latest" },
  ]);
  assert.equal(report.entries[0]!.files, 5);
  assert.deepEqual(report.moved, ["Latest"]);
  assert.ok(fs.existsSync(media("Latest", "serenity001")));
  assert.equal(channels.isPlaced(SERENITY), false);
});

test("the run stops at the first move that does not finish and leaves the rest where they are", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Harbour", ["anchor00001"]);
  follow(TIDE, "Tide", ["tide0000001"]);
  known(SERENITY, "Serenity");
  known(ANCHOR, "Anchor");
  known(TIDE, "Tide");
  const seen: string[] = [];
  const announce = (_event: string, data: object) => {
    const moving = placementReport().entries.find((entry) => entry.state === "moving")?.playlistId;
    if (moving && !seen.includes(moving)) seen.push(moving);
    // Something else writes where the second playlist goes, after its dry run was clean.
    if (moving === ANCHOR && "playlistId" in data && !fs.existsSync(path.join(YOUTUBE, "Anchor", "Harbour"))) {
      fs.mkdirSync(path.join(YOUTUBE, "Anchor", "Harbour"), { recursive: true });
      fs.writeFileSync(path.join(YOUTUBE, "Anchor", "Harbour", "late.m4a"), "late");
    }
  };

  const started = startPlacement({ ...deps, announce });
  await started;

  assert.deepEqual(seen, [SERENITY, ANCHOR]);
  assert.deepEqual(waits(), [
    [ANCHOR, "waiting", "refused"],
    [TIDE, "waiting", "not_run"],
  ]);
  assert.deepEqual(placementReport().moved, ["Latest"]);
  assert.ok(fs.existsSync(media("Harbour", "anchor00001")));
  assert.ok(fs.existsSync(media("Tide", "tide0000001")));
  assert.equal(findPlaylist(TIDE)?.folder, "Tide");
  assert.equal(folderMoveOfPlaylist(TIDE), null);

  fs.rmSync(path.join(YOUTUBE, "Anchor"), { recursive: true });
  assert.deepEqual((await run()).entries, []);
  assert.equal(findPlaylist(TIDE)?.folder, "Tide/Latest");
});

test("from the moment a run starts, every folder that waits its turn is held, and released when the run ends", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Harbour", ["anchor00001"]);
  follow(TIDE, "Tide", ["tide0000001"]);
  known(SERENITY, "Serenity");
  known(ANCHOR, "Anchor");

  const started = startPlacement(deps);

  assert.equal(placementReport().running, true);
  assert.equal(startPlacement(deps), null);
  assert.equal(folderMoveHolding(media("Latest", "serenity001"))?.playlistId, SERENITY);
  assert.equal(folderMoveHolding(path.join(YOUTUBE, "Anchor", "Harbour", "new download [x].m4a"))?.playlistId, ANCHOR);
  assert.equal(folderMoveOfPlaylist(ANCHOR)?.playlistId, ANCHOR);
  assert.equal(folderMoveOfPlaylist(TIDE), null);
  await started;
  assert.equal(folderMoveOfPlaylist(ANCHOR), null);
  assert.equal(folderMoveHolding(media("Anchor/Harbour", "anchor00001")), null);
});

test("a run asked for while one is going follows it, so a channel learned meanwhile is not left waiting", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Harbour", ["anchor00001"]);
  known(SERENITY, "Serenity");
  const first = startPlacement(deps);
  known(ANCHOR, "Anchor");
  assert.equal(startPlacement(deps, { queueIfRunning: true }), null);
  await first;
  for (let tries = 0; tries < 200 && findPlaylist(ANCHOR)?.folder !== "Anchor/Harbour"; tries++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(findPlaylist(ANCHOR)?.folder, "Anchor/Harbour");
  for (let tries = 0; tries < 200 && placementReport().running; tries++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(placementReport().moved, ["Latest", "Latest"]);
});

test("on a disk without hard links nothing is moved until a person says so", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  known(SERENITY, "Serenity");
  const link = fs.promises.link;
  fs.promises.link = () =>
    Promise.reject(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));
  try {
    const before = everyFile();
    const report = await run();
    assert.deepEqual(report.entries[0]?.wait, { code: "no_hard_links", tree: "media", path: YOUTUBE });
    assert.deepEqual(everyFile(), before);
    assert.deepEqual(listing(YOUTUBE), ["Latest"]);

    assert.deepEqual((await run({ withoutLinks: true })).moved, ["Latest"]);
    assert.ok(fs.existsSync(media("Serenity/Latest", "serenity001")));
  } finally {
    fs.promises.link = link;
  }
});

test("a move a crash cut off after its paths were rewritten is not planned again", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  known(SERENITY, "Serenity");
  assert.equal((await moveFolder(deps, SERENITY, { channel: "Serenity", name: "Latest" })).kind, "moved");
  assert.equal(channels.isPlaced(SERENITY), false);
  const before = everyFile();

  assert.deepEqual(await run(), { running: false, refusal: null, moved: [], entries: [] });

  assert.equal(channels.isPlaced(SERENITY), true);
  assert.deepEqual(everyFile(), before);
});

test("a playlist whose earlier move stopped waits for a person, and its record is left alone", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  known(SERENITY, "Serenity");
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, { channel: "Serenity", name: "Latest" });
  intent.writeIntent(move!);
  fs.rmSync(media("Latest", "serenity001"));
  const before = everyFile();

  await run();

  assert.deepEqual(waits(), [[SERENITY, "waiting", "stopped"]]);
  assert.deepEqual(everyFile(), before);
  assert.ok(intent.pendingMove(SERENITY));
});

test("playlists that share one folder are split into the folders of their channels", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  follow(TIDE, "Latest", ["tide0000001"]);
  known(SERENITY, "Serenity");
  known(ANCHOR, "Anchor");

  await run();

  assert.deepEqual(waits(), [[TIDE, "waiting", "channel_unknown"]]);
  assert.equal(videoRow("serenity001").media_path, "YouTube/Serenity/Latest/Talk serenity001 [serenity001].m4a");
  assert.equal(videoRow("anchor00001").media_path, "YouTube/Anchor/Latest/Talk anchor00001 [anchor00001].m4a");
  assert.equal(listing(path.join(YOUTUBE, "Latest"))?.length, 4);
  assert.equal(videoRow("tide0000001").media_path, "YouTube/Latest/Talk tide0000001 [tide0000001].m4a");
});

test("a playlist the owner chose to leave where it is stops waiting", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  await run();
  assert.deepEqual(waits(), [[SERENITY, "waiting", "channel_unknown"]]);
  keepPlacement(deps, SERENITY);
  assert.deepEqual((await run()).entries, []);
  known(SERENITY, "Serenity");
  assert.deepEqual((await run()).entries, []);
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
});

test("the dry run says what would move and what would wait, and changes neither the disk nor the database", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  follow(TIDE, "Tide", ["tide0000001"]);
  known(SERENITY, "Serenity");
  known(TIDE, "Tide");
  fs.mkdirSync(path.join(YOUTUBE, "Tide", "Latest"));
  fs.writeFileSync(path.join(YOUTUBE, "Tide", "Latest", "in the way.m4a"), "x");
  const tables = () =>
    [
      "youtube_playlists",
      "youtube_channels",
      "youtube_playlist_channels",
      "youtube_videos",
      "youtube_folder_moves",
    ].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const before = [everyFile(), tables()];

  const result = await placementDryRun(deps);

  assert.deepEqual([everyFile(), tables()], before);
  assert.equal(result.refusal, null);
  assert.deepEqual(
    result.links.map((root) => root.supported),
    [null, null],
  );
  assert.deepEqual(
    result.rows.map((row) => [row.title, row.from, row.to, row.mode, row.files, row.blocks.length]),
    [
      ["Latest", "Latest", "Serenity/Latest", "split", { media: 4, notes: 1, backups: 0 }, 0],
      ["Latest", "Latest", null, null, { media: 0, notes: 0, backups: 0 }, 1],
      ["Latest", "Tide", "Tide/Latest", "split", { media: 4, notes: 1, backups: 0 }, 1],
    ],
  );
  assert.match(result.rows[2]!.blocks[0]!, /Tide\/Latest/);
  const probed = await placementDryRun(deps, { probeLinks: true });
  assert.deepEqual(
    probed.links.map((root) => root.supported),
    [true, true],
  );
  assert.deepEqual([everyFile(), tables()], before);
});
