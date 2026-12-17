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
  store,
  T0,
  videoRow,
} from "../folder-move/folder-move.fixtures.js";

const channels = await import("../channels.js");
const { defaultPlaylistFields, findPlaylist, savePlaylist } = await import("../playlists.js");
const { folderMoveHolding, folderMoveOfPlaylist } = await import("../../folder-move-lock.js");
const { moveFolder } = await import("../folder-move/index.js");
const { buildMove } = await import("../folder-move/plan.js");
const { placementReport, resetPlacementReport, startPlacement } = await import("./run.js");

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
const report = () => placementReport(store);
const waits = () => report().entries.map((entry) => [entry.playlistId, entry.state, entry.wait?.code ?? null]);
const pending = () => report().pending.map((each) => [each.playlistId, each.to]);
const run = async (options = {}) => {
  const started = startPlacement(deps, options);
  assert.ok(started, "a run is already going");
  await started;
  return report();
};
const NOTHING = { running: false, refusal: null, entries: [], pending: [] };

test("nothing moves until it is asked for, and then every pending playlist moves under its channel once", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Harbour", ["anchor00001"]);
  known(SERENITY, "Serenity");
  known(ANCHOR, "Anchor");
  const before = everyFile();
  assert.deepEqual(pending(), [
    [SERENITY, "Serenity/Latest"],
    [ANCHOR, "Anchor/Harbour"],
  ]);
  assert.deepEqual(everyFile(), before);

  assert.deepEqual(await run(), { ...NOTHING, moved: ["Latest", "Latest"] });

  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity/Latest");
  assert.equal(findPlaylist(ANCHOR)?.folder, "Anchor/Harbour");
  assert.ok(fs.existsSync(media("Serenity/Latest", "serenity001")));
  assert.ok(fs.existsSync(path.join(NOTES, "Anchor", "Harbour", "Talk anchor00001 (anchor00001).md")));

  // A folder renamed by hand afterwards is not offered a move back.
  assert.equal((await moveFolder(deps, SERENITY, "Renamed by hand")).kind, "moved");
  const after = everyFile();
  assert.deepEqual(await run(), { ...NOTHING, moved: ["Latest", "Latest"] });
  assert.deepEqual(everyFile(), after);
});

test("a new installation has nothing to migrate: a follow made now is never pending, whatever its folder", () => {
  assert.deepEqual(report(), { ...NOTHING, moved: [] });
  follow(SERENITY, "Somewhere else", ["serenity001"]);
  known(SERENITY, "Serenity");
  channels.markPlaced(SERENITY, T0);
  follow(ANCHOR, "No channel yet", []);
  channels.markPlaced(ANCHOR, T0);
  assert.deepEqual(report(), { ...NOTHING, moved: [] });
});

test("only the playlists asked for are moved", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Harbour", ["anchor00001"]);
  known(SERENITY, "Serenity");
  known(ANCHOR, "Anchor");

  const after = await run({ playlistIds: [ANCHOR] });

  assert.deepEqual(after.moved, ["Latest"]);
  assert.deepEqual(pending(), [[SERENITY, "Serenity/Latest"]]);
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.equal(findPlaylist(ANCHOR)?.folder, "Anchor/Harbour");
});

test("a playlist whose channel is not known is not moved and says why, and a followed channel is known without a listing", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  savePlaylist({ id: UPLOADS, title: "Serenity", youtubeTitle: "Serenity", ...defaultPlaylistFields("Serenity") });
  db.prepare(
    `INSERT INTO youtube_videos (video_id, playlist_id, title, channel, status, created_at, updated_at)
     VALUES ('upload00001', ?, 'Upload', 'Serenity', 'new', ?, ?)`,
  ).run(UPLOADS, T0, T0);
  const before = everyFile();
  assert.deepEqual(pending(), [
    [SERENITY, null],
    [UPLOADS, "Serenity/Videos"],
  ]);

  const after = await run();

  assert.deepEqual(waits(), [[SERENITY, "waiting", "channel_unknown"]]);
  assert.deepEqual(after.moved, ["Serenity"]);
  assert.equal(findPlaylist(UPLOADS)?.folder, "Serenity/Videos");
  assert.deepEqual(everyFile(), before);
  assert.deepEqual(pending(), [[SERENITY, null]]);
});

test("nothing moves while the notes folder or the download folder looks unmounted", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  known(SERENITY, "Serenity");
  fs.rmSync(NOTES, { recursive: true });
  fs.mkdirSync(NOTES);
  const before = everyFile();

  const after = await run();

  assert.deepEqual(after.refusal, { code: "volume_away", tree: "notes", path: NOTES });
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

  const after = await run();

  assert.deepEqual(waits(), [[SERENITY, "waiting", "refused"]]);
  const wait = after.entries[0]!.wait;
  assert.deepEqual(wait?.code === "refused" && wait.refusals, [
    { code: "target_exists", path: "YouTube/Serenity/Latest" },
  ]);
  assert.equal(after.entries[0]!.files, 5);
  assert.deepEqual(after.moved, ["Latest"]);
  assert.ok(fs.existsSync(media("Latest", "serenity001")));
});

test("the run stops at the first move that does not finish, leaves the rest, and goes on when asked again", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Harbour", ["anchor00001"]);
  follow(TIDE, "Tide", ["tide0000001"]);
  known(SERENITY, "Serenity");
  known(ANCHOR, "Anchor");
  known(TIDE, "Tide");
  const seen: string[] = [];
  const announce = (_event: string, data: object) => {
    const moving = report().entries.find((entry) => entry.state === "moving")?.playlistId;
    if (moving && !seen.includes(moving)) seen.push(moving);
    // Something else writes where the second playlist goes, after its dry run was clean.
    if (moving === ANCHOR && "playlistId" in data && !fs.existsSync(path.join(YOUTUBE, "Anchor", "Harbour"))) {
      fs.mkdirSync(path.join(YOUTUBE, "Anchor", "Harbour"), { recursive: true });
      fs.writeFileSync(path.join(YOUTUBE, "Anchor", "Harbour", "late.m4a"), "late");
    }
  };

  await startPlacement({ ...deps, announce });

  assert.deepEqual(seen, [SERENITY, ANCHOR]);
  assert.deepEqual(waits(), [
    [ANCHOR, "waiting", "refused"],
    [TIDE, "waiting", "not_run"],
  ]);
  assert.deepEqual(report().moved, ["Latest"]);
  assert.ok(fs.existsSync(media("Harbour", "anchor00001")));
  assert.ok(fs.existsSync(media("Tide", "tide0000001")));
  assert.equal(folderMoveOfPlaylist(TIDE), null);

  fs.rmSync(path.join(YOUTUBE, "Anchor"), { recursive: true });
  assert.deepEqual(await run(), { ...NOTHING, moved: ["Latest", "Latest", "Latest"] });
  assert.equal(findPlaylist(TIDE)?.folder, "Tide/Latest");
});

test("from the moment a run starts, every folder that waits its turn is held, and released when the run ends", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Harbour", ["anchor00001"]);
  follow(TIDE, "Tide", ["tide0000001"]);
  known(SERENITY, "Serenity");
  known(ANCHOR, "Anchor");

  const started = startPlacement(deps);

  assert.equal(report().running, true);
  assert.equal(startPlacement(deps), null);
  assert.equal(folderMoveHolding(media("Latest", "serenity001"))?.playlistId, SERENITY);
  assert.equal(folderMoveHolding(path.join(YOUTUBE, "Anchor", "Harbour", "new download [x].m4a"))?.playlistId, ANCHOR);
  assert.equal(folderMoveOfPlaylist(ANCHOR)?.playlistId, ANCHOR);
  assert.equal(folderMoveOfPlaylist(TIDE), null);
  await started;
  assert.equal(folderMoveOfPlaylist(ANCHOR), null);
  assert.equal(folderMoveHolding(media("Anchor/Harbour", "anchor00001")), null);
});

test("on a disk without hard links a playlist is not moved and says why, until a person chooses the move without them", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  known(SERENITY, "Serenity");
  const link = fs.promises.link;
  fs.promises.link = () =>
    Promise.reject(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));
  try {
    const before = everyFile();
    const after = await run();
    assert.deepEqual(after.entries[0]?.wait, { code: "no_hard_links", tree: "media", path: YOUTUBE });
    assert.deepEqual(everyFile(), before);

    // Two empty files a stop left in the middle of an earlier test are removed by the next one.
    fs.writeFileSync(path.join(YOUTUBE, ".subsmelt-link-probe-1-1"), "");
    fs.writeFileSync(path.join(YOUTUBE, ".subsmelt-link-probe-1-1.2"), "");
    await run();
    assert.deepEqual(listing(YOUTUBE), ["Latest"]);

    assert.deepEqual((await run({ withoutLinks: true })).moved, ["Latest"]);
    assert.ok(fs.existsSync(media("Serenity/Latest", "serenity001")));
  } finally {
    fs.promises.link = link;
  }
});

test("a move a crash cut off after its paths were rewritten is not offered again", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  known(SERENITY, "Serenity");
  assert.equal((await moveFolder(deps, SERENITY, { channel: "Serenity", name: "Latest" })).kind, "moved");
  const before = everyFile();

  assert.deepEqual(await run(), { ...NOTHING, moved: [] });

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
