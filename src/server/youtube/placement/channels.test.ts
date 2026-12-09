import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ANCHOR, db, follow, SERENITY } from "../folder-move/folder-move.fixtures.js";

const channels = await import("../channels.js");
const { defaultPlaylistFields, findPlaylist, readPlaylists, savePlaylist } = await import("../playlists.js");
const { followFolder, planTargets } = await import("./targets.js");

const SERENITY_ID = "UCserenity0000000000000a";
const OTHER_SERENITY_ID = "UCserenity0000000000000b";
const UPLOADS = "UUserenity0000000000000a";
const THIRD = "PLthird000000001";

beforeEach(() => {
  db.exec("DELETE FROM youtube_channels; DELETE FROM youtube_playlist_channels");
});

const seen = (channelId: string | null, channel: string | null) => ({ channelId, channel });
const targets = () =>
  planTargets(channels.waitingPlaylists(readPlaylists()), readPlaylists(), channels.channelOf).map((target) => [
    target.playlist.id,
    target.to && `${target.to.channel}/${target.to.name}`,
    target.inPlace,
  ]);

test("a channel gets one folder, which stays when the channel renames itself", () => {
  follow(SERENITY, "Latest", []);
  assert.equal(channels.learnChannel(SERENITY, seen(SERENITY_ID, "Serenity"))?.folder, "Serenity");
  assert.deepEqual(channels.learnChannel(SERENITY, seen(SERENITY_ID, "Serenity Sails")), {
    key: SERENITY_ID,
    name: "Serenity Sails",
    folder: "Serenity",
  });
  assert.equal(channels.learnChannel(SERENITY, seen(null, null)), null);
  assert.equal(channels.channelOf(SERENITY)?.folder, "Serenity");
});

test("two channels with one name, or names a disk or the notes folder would merge, get folders of their own", () => {
  follow(SERENITY, "Latest", []);
  follow(ANCHOR, "Latest", []);
  follow(THIRD, "Latest", []);
  channels.learnChannel(SERENITY, seen(SERENITY_ID, "Serenity"));
  assert.equal(channels.learnChannel(ANCHOR, seen(OTHER_SERENITY_ID, "SERENITY"))?.folder, "SERENITY (2)");
  // The decomposed spelling of an accented name is the same folder on a disk that normalises names.
  const composed = channels.learnChannel(THIRD, seen("UCthird00000000000000001", "Sérénité #1"))!;
  assert.equal(composed.folder, "Sérénité 1");
  assert.equal(channels.learnChannel(THIRD, seen("UCthird00000000000000002", "Sérénité ^1"))?.folder, "Sérénité 1 (2)");
});

test("a channel name that is no folder name is made into one", () => {
  follow(SERENITY, "Latest", []);
  assert.equal(channels.learnChannel(SERENITY, seen("UCa", 'A/B: "C" <D>?'))?.folder, "A B C D");
  assert.equal(channels.learnChannel(SERENITY, seen("UCb", "..."))?.folder, "Channel");
  assert.equal(channels.learnChannel(SERENITY, seen("UCc", "x".repeat(200)))?.folder.length, 80);
});

test("a channel known by name alone is the same channel once YouTube gives its id", () => {
  follow(SERENITY, "Latest", []);
  channels.learnChannel(SERENITY, seen(null, "Serenity"));
  channels.learnChannel(SERENITY, seen(SERENITY_ID, "Serenity"));
  assert.deepEqual(channels.readChannels(), [{ key: SERENITY_ID, name: "Serenity", folder: "Serenity" }]);
  assert.equal(channels.channelOf(SERENITY)?.key, SERENITY_ID);
});

test("a later listing without the channel's id keeps the channel the playlist has", () => {
  follow(SERENITY, "Latest", []);
  channels.learnChannel(SERENITY, seen(SERENITY_ID, "Serenity"));
  assert.equal(channels.learnChannel(SERENITY, seen(null, "serenity"))?.key, SERENITY_ID);
  assert.deepEqual(channels.readChannels(), [{ key: SERENITY_ID, name: "Serenity", folder: "Serenity" }]);
  assert.equal(channels.channelOf(SERENITY)?.key, SERENITY_ID);
});

test("each waiting playlist goes under its channel and keeps the folder name it has", () => {
  follow(SERENITY, "Latest", []);
  follow(ANCHOR, "My harbour talks", []);
  follow(THIRD, "Unsorted", []);
  channels.learnChannel(SERENITY, seen(SERENITY_ID, "Serenity"));
  channels.learnChannel(ANCHOR, seen("UCanchor", "Anchor"));
  assert.deepEqual(targets(), [
    [SERENITY, "Serenity/Latest", false],
    [ANCHOR, "Anchor/My harbour talks", false],
    [THIRD, null, false],
  ]);
});

test("a folder named like its channel takes the playlist's own title, and a followed channel takes Videos", () => {
  follow(SERENITY, "serenity", []);
  savePlaylist({ id: UPLOADS, title: "Serenity", youtubeTitle: "Serenity", ...defaultPlaylistFields("Serenity") });
  channels.learnChannel(SERENITY, seen(SERENITY_ID, "Serenity"));
  channels.learnChannel(UPLOADS, seen(SERENITY_ID, "Serenity"));
  assert.deepEqual(targets(), [
    [SERENITY, "Serenity/Latest", false],
    [UPLOADS, "Serenity/Videos", false],
  ]);
});

test("two playlists of one channel that share a folder do not get one target", () => {
  follow(SERENITY, "Latest", []);
  follow(ANCHOR, "Latest", []);
  savePlaylist({ ...findPlaylist(ANCHOR)!, name: "Harbour days" });
  follow(THIRD, "Latest", []);
  for (const id of [SERENITY, ANCHOR, THIRD]) channels.learnChannel(id, seen(SERENITY_ID, "Serenity"));
  assert.deepEqual(targets(), [
    [SERENITY, "Serenity/Latest", false],
    [ANCHOR, "Serenity/Harbour days", false],
    [THIRD, "Serenity/Latest (2)", false],
  ]);
});

test("a playlist already under its channel's folder is in place, whatever its own folder is called", () => {
  follow(SERENITY, "serenity/Renamed by hand", []);
  channels.learnChannel(SERENITY, seen(SERENITY_ID, "Serenity"));
  assert.deepEqual(targets(), [[SERENITY, null, true]]);
  channels.markPlaced(SERENITY, "2026-12-09T00:00:00.000Z");
  assert.deepEqual(targets(), []);
});

test("renaming a channel's folder makes its playlists in the old folder wait again, and only those", () => {
  follow(SERENITY, "Serenity/Latest", []);
  follow(ANCHOR, "Elsewhere/Talks", []);
  for (const id of [SERENITY, ANCHOR]) {
    channels.learnChannel(id, seen(SERENITY_ID, "Serenity"));
    channels.markPlaced(id, "2026-12-09T00:00:00.000Z");
  }
  follow(THIRD, "Anchor/Latest", []);
  channels.learnChannel(THIRD, seen("UCanchor", "Anchor"));

  const rename = (folder: unknown) => channels.renameChannelFolder(SERENITY_ID, folder, readPlaylists());
  assert.equal(rename("a/b").ok, false);
  assert.deepEqual(rename("Serenity"), { ok: false, code: "same_folder" });
  assert.deepEqual(rename("SERENITY"), { ok: false, code: "respelled" });
  assert.equal((rename("anchor") as { code: string }).code, "folder_in_use");
  const renamed = rename("Calm Seas");
  assert.deepEqual(renamed, {
    ok: true,
    channel: { key: SERENITY_ID, name: "Serenity", folder: "Calm Seas" },
    waiting: [SERENITY],
  });
  assert.deepEqual(targets(), [
    [SERENITY, "Calm Seas/Latest", false],
    [THIRD, null, true],
  ]);
});

test("a channel's sharing is all, none or mixed by its followed playlists", () => {
  follow(SERENITY, "Latest", []);
  follow(ANCHOR, "Talks", []);
  for (const id of [SERENITY, ANCHOR]) channels.learnChannel(id, seen(SERENITY_ID, "Serenity"));
  const sharing = () => channels.channelSummaries(readPlaylists()).map((channel) => channel.sharing);
  assert.deepEqual(sharing(), ["none"]);
  savePlaylist({ ...findPlaylist(SERENITY)!, secondBrainExport: true });
  assert.deepEqual(sharing(), ["mixed"]);
  savePlaylist({ ...findPlaylist(ANCHOR)!, secondBrainExport: true });
  assert.deepEqual(sharing(), ["all"]);
});

test("a new follow starts in its channel's folder under its own title", () => {
  const taken = (folder: string) => folder === "Serenity/Latest";
  assert.equal(
    followFolder({ id: SERENITY, youtubeTitle: "Latest" }, "Serenity", () => false),
    "Serenity/Latest",
  );
  assert.equal(followFolder({ id: SERENITY, youtubeTitle: "Latest" }, "Serenity", taken), "Serenity/Latest (2)");
  assert.equal(followFolder({ id: UPLOADS, youtubeTitle: "Serenity" }, "Serenity", taken), "Serenity/Videos");
});
