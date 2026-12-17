import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import { makeYoutubePlaylist } from "../../test-fixtures";
import type { YoutubeChannelSummary, YoutubePlacementEntry, YoutubePlacementReport } from "../../types";
import { groupByChannel, matchesSearch } from "./channel-groups";
import { PlacementBanner } from "./PlacementBanner";
import { PlaylistList } from "./PlaylistList";
import type { usePlaylistActions } from "./usePlaylistActions";

const LATEST = makeYoutubePlaylist({ id: "PLserenitylatest1", title: "Latest", folder: "Serenity/Latest" });
const TALKS = makeYoutubePlaylist({
  id: "PLserenitytalks01",
  title: "Talks",
  folder: "Serenity/Talks",
  secondBrainExport: true,
});
const HARBOUR = makeYoutubePlaylist({ id: "PLanchorharbour01", title: "Harbour days", folder: "Anchor/Harbour days" });
const OLD = makeYoutubePlaylist({ id: "PLoldfollow000001", title: "Old follow", folder: "Old follow" });

const channel = (over: Partial<YoutubeChannelSummary>): YoutubeChannelSummary => ({
  key: "UCserenity",
  name: "Serenity",
  folder: "Serenity",
  playlistIds: [LATEST.id, TALKS.id],
  sharing: "mixed",
  ...over,
});
const ANCHOR = channel({
  key: "UCanchor",
  name: "Anchor",
  folder: "Anchor",
  playlistIds: [HARBOUR.id],
  sharing: "none",
});

const actions = { isChecking: () => false } as unknown as ReturnType<typeof usePlaylistActions>;
const list = (playlists: (typeof LATEST)[], channels: YoutubeChannelSummary[]) =>
  renderPage(
    <PlaylistList
      playlists={playlists}
      channels={channels}
      downloadDir="YouTube"
      actions={actions}
      onOpen={() => undefined}
      onEdit={() => undefined}
    />,
  );

test("playlists are grouped under their channels, and those of no known channel come last", () => {
  const groups = groupByChannel([OLD, HARBOUR, TALKS, LATEST], [ANCHOR, channel({})]);
  assert.deepEqual(
    groups.map((group) => [group.channel?.name ?? null, group.playlists.map((playlist) => playlist.title)]),
    [
      ["Anchor", ["Harbour days"]],
      ["Serenity", ["Talks", "Latest"]],
      [null, ["Old follow"]],
    ],
  );
  assert.deepEqual(groupByChannel([LATEST], [ANCHOR, channel({})]).length, 1);
  assert.deepEqual(groupByChannel([], [ANCHOR]), []);
});

test("a search finds a playlist by its channel's name", () => {
  assert.equal(matchesSearch(LATEST, "Serenity", " seren "), true);
  assert.equal(matchesSearch(HARBOUR, "Anchor", "seren"), false);
  assert.equal(matchesSearch(OLD, undefined, ""), true);
});

test("the list heads each channel with its name, folder, playlist count and sharing", () => {
  const page = list([LATEST, TALKS, HARBOUR, OLD], [ANCHOR, channel({})]);
  assert.deepEqual(page.headings, ["Anchor", "Serenity", "Channel not known yet"]);
  assert.match(page.text, /2 playlists · YouTube\/Serenity/);
  assert.match(page.text, /1 playlist · YouTube\/Anchor/);
  assert.match(page.text, /Some playlists are shared/);
  assert.match(page.text, /No playlist is shared/);
  assert.equal((page.html.match(/type="checkbox"/g) ?? []).length, 2);
});

test("a channel whose playlists are all shared shows its switch on, and one channel alone is still headed", () => {
  const page = list([TALKS], [channel({ playlistIds: [TALKS.id], sharing: "all" })]);
  assert.deepEqual(page.headings, ["Serenity"]);
  assert.match(page.html, /type="checkbox"[^>]*checked/);
  assert.match(page.text, /Every playlist is shared, and so is one followed later/);
});

const entry = (over: Partial<YoutubePlacementEntry>): YoutubePlacementEntry => ({
  playlistId: LATEST.id,
  title: "Latest",
  channel: "Serenity",
  from: "Latest",
  to: "Serenity/Latest",
  state: "waiting",
  wait: { code: "not_run" },
  files: 12,
  ...over,
});
const reportOf = (over: Partial<YoutubePlacementReport>): YoutubePlacementReport => ({
  running: false,
  refusal: null,
  moved: [],
  entries: [],
  pending: [],
  ...over,
});
const banner = (over: Partial<YoutubePlacementReport> | null) =>
  renderPage(<PlacementBanner report={over ? reportOf(over) : undefined} onOpen={() => undefined} />);
const MIGRATION = /old folder|channel folder|channels' folders/i;

test("a new installation shows no migration banner, button, mark or text anywhere on the list", () => {
  assert.equal(banner(null).text, "");
  assert.equal(banner({}).text, "");
  const page = renderPage(
    <PlaylistList
      playlists={[LATEST, TALKS]}
      channels={[channel({})]}
      placement={reportOf({})}
      downloadDir="YouTube"
      actions={actions}
      onOpen={() => undefined}
      onEdit={() => undefined}
    />,
  );
  assert.doesNotMatch(page.text, MIGRATION);
  assert.ok(!page.buttons.some((label) => /Move/.test(label)));
});

test("after the last playlist has moved, the banner is gone even though earlier moves are on record", () => {
  assert.equal(banner({ moved: ["Latest", "Talks"] }).text, "");
});

test("playlists still in their old folders offer one button to move them all", () => {
  const page = banner({
    pending: [
      { playlistId: LATEST.id, to: "Serenity/Latest" },
      { playlistId: OLD.id, to: null },
    ],
  });
  assert.deepEqual(page.headings, ["1 playlist is still in its old folder"]);
  assert.deepEqual(page.buttons, ["Move all into channel folders"]);
});

test("a playlist whose channel is not known alone shows no banner; its own row says why and offers no move", () => {
  const placement = reportOf({ pending: [{ playlistId: OLD.id, to: null }] });
  assert.equal(banner(placement).text, "");
  const page = renderPage(
    <PlaylistList
      playlists={[OLD, LATEST]}
      channels={[channel({ playlistIds: [LATEST.id] })]}
      placement={placement}
      downloadDir="YouTube"
      actions={actions}
      onOpen={() => undefined}
      onEdit={() => undefined}
    />,
  );
  assert.equal((page.text.match(/Still in its old folder/g) ?? []).length, 1);
  assert.match(page.text, /YouTube has not named this playlist's channel yet\. Check the playlist, then move it\./);
  assert.ok(!page.buttons.includes("Move into channel folder"));
});

test("only a playlist still in its old folder carries the mark and its own move button", () => {
  const page = renderPage(
    <PlaylistList
      playlists={[LATEST, TALKS]}
      channels={[channel({})]}
      placement={reportOf({ pending: [{ playlistId: LATEST.id, to: "Serenity/Latest" }] })}
      downloadDir="YouTube"
      actions={actions}
      onOpen={() => undefined}
      onEdit={() => undefined}
    />,
  );
  assert.deepEqual(page.headings, ["Serenity"]);
  assert.equal((page.text.match(/Still in its old folder/g) ?? []).length, 1);
  assert.equal(page.buttons.filter((label) => label === "Move into channel folder").length, 1);
});

test("a running move names what is moving and offers nothing to press", () => {
  const page = banner({
    running: true,
    moved: ["Talks"],
    pending: [{ playlistId: LATEST.id, to: "Serenity/Latest" }],
    entries: [entry({ state: "moving", wait: null }), entry({ playlistId: "b", state: "queued", wait: null })],
  });
  assert.deepEqual(page.headings, ["Moving playlists into their channels' folders"]);
  assert.match(page.text, /1 playlist moved so far/);
  assert.match(page.text, /Latest → Serenity\/Latest · 12 files/);
  assert.match(page.text, /Moving now/);
  assert.match(page.text, /Waiting for its turn/);
  assert.deepEqual(page.buttons, ["Serenity · Latest", "Serenity · Latest"]);
});

test("after a move that left playlists behind, each says why and the move can be asked again", () => {
  const page = banner({
    pending: [
      { playlistId: LATEST.id, to: "Serenity/Latest" },
      { playlistId: "c", to: "Serenity/Talks" },
    ],
    entries: [
      entry({ wait: { code: "refused", refusals: [{ code: "target_exists", path: "YouTube/Serenity/Latest" }] } }),
      entry({ playlistId: "c", wait: { code: "stopped", failure: null, error: null } }),
    ],
  });
  assert.deepEqual(page.headings, ["2 playlists are not in their channels' folders yet"]);
  assert.match(page.text, /YouTube\/Serenity\/Latest/);
  assert.match(page.text, /Its move started and did not finish/);
  assert.equal(page.buttons.filter((label) => label === "Move all into channel folders").length, 1);
  assert.ok(!page.buttons.includes("Move without hard links"));
});

test("a disk without hard links says so and offers the move only as an explicit choice", () => {
  const page = banner({
    pending: [{ playlistId: LATEST.id, to: "Serenity/Latest" }],
    entries: [entry({ wait: { code: "no_hard_links", tree: "media", path: "/media/YouTube" } })],
  });
  assert.match(page.text, /The disk at \/media\/YouTube cannot give a file a second name/);
  assert.ok(page.buttons.includes("Move without hard links"));
});

test("a move that could not start says why, as an alert", () => {
  const page = banner({
    refusal: { code: "volume_away", tree: "notes", path: "/notes" },
    pending: [{ playlistId: LATEST.id, to: "Serenity/Latest" }],
    entries: [entry({})],
  });
  assert.deepEqual(page.headings, ["No playlist was moved into its channel's folder"]);
  assert.match(page.html, /role="alert"/);
  assert.match(page.text, /\/notes/);
});

test("a long list of playlists left behind is cut, with a count of the rest", () => {
  const entries = Array.from({ length: 11 }, (_, index) =>
    entry({ playlistId: `p${index}`, title: `Playlist ${index}` }),
  );
  const page = banner({ pending: entries.map((each) => ({ playlistId: each.playlistId, to: each.to })), entries });
  assert.match(page.text, /and 3 more playlists/);
});
