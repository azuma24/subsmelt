import test from "node:test";
import assert from "node:assert/strict";
import { type QuerySeed, renderPage, SeededError } from "../../test-render";
import { makeYoutubePlaylist } from "../../test-fixtures";
import type { YoutubePlaylist } from "../../types";
import { YoutubeSharedPlaylists } from "../settings/sections/YoutubeSharedPlaylists";
import { KnowledgeBaseGuide } from "./KnowledgeBaseGuide";
import { NotesPage } from "./NotesPage";

const ORIGIN = "http://192.168.1.20:3000";
const SERENITY = makeYoutubePlaylist({ id: "PLserenity0000000001", title: "Serenity talks", secondBrainExport: true });
const ANCHOR = makeYoutubePlaylist({ id: "PLanchor000000000002", title: "Anchor workshops", secondBrainExport: true });
const COOKING = makeYoutubePlaylist({ id: "PLcooking00000000003", title: "Weeknight cooking" });
const FOLDER_OK = { path: "/notes", exists: true, writable: true };

function seed({
  playlists = [SERENITY, ANCHOR, COOKING],
  folder = FOLDER_OK,
  syncState,
  withheld = [],
}: {
  playlists?: YoutubePlaylist[];
  folder?: typeof FOLDER_OK;
  syncState?: unknown;
  withheld?: YoutubePlaylist[];
} = {}): QuerySeed {
  const selection = playlists
    .filter((p) => p.secondBrainExport)
    .map((p) => ({ playlistId: p.id, title: p.title, folder: p.folder }));
  return [
    [["youtube", "playlists"], { playlists }],
    [
      ["youtube", "sync-state"],
      syncState ?? {
        generation: "3f9a1c2b7d4e6f80",
        head: "3f9a1c2b7d4e6f80.9",
        selectionRevision: "a91c0d4e2b7f3a66",
        selection,
        notesRoot: { exists: folder.exists, writable: folder.writable },
      },
    ],
    [
      ["youtube", "notes", "", "", "all", 1, 0],
      {
        notes: [],
        total: 9,
        health: { ...folder, blocked: !folder.writable },
        countsByPlaylist: {
          [SERENITY.id]: { saved: 4, blocked: 0 },
          [ANCHOR.id]: { saved: 1, blocked: 0 },
          [COOKING.id]: { saved: 2, blocked: 1 },
        },
      },
    ],
    [
      ["youtube", "second-brain"],
      {
        folders: selection.filter((p) => !withheld.some((w) => w.id === p.playlistId)).map((p) => p.folder),
        withheld: withheld.map((p) => ({ id: p.id, title: p.title })),
      },
    ],
    [
      ["youtube", "status"],
      {
        ytdlp: { available: true, version: "2026.08.19", path: null },
        ffmpeg: { available: true, version: "7" },
        notes: folder,
        cookies: { present: false, updatedAt: null },
        cooldown: null,
        unmountedDownloadFolders: [],
      },
    ],
  ];
}

const guide = (querySeed: QuerySeed) => renderPage(<KnowledgeBaseGuide origin={ORIGIN} />, querySeed);

test("the guide lists the shared playlists with their note folders and counts, and the notes folder", () => {
  const { text } = guide(seed());
  assert.match(
    text,
    /Shared right now Anchor workshops Anchor workshops \/ · 1 note Serenity talks Serenity talks \/ · 4 notes/,
  );
  assert.doesNotMatch(text, /Weeknight cooking/);
  assert.match(text, /Notes folder \/notes ✓ Mounted and writable/);
});

test("the guide offers this server's requests to copy, the sync steps, what off does and the security note", () => {
  const { text, html, buttons } = guide(seed());
  for (const path of [
    "/api/youtube/notes/sync-state",
    "/api/youtube/notes/changes?limit=100",
    "/api/youtube/notes/VIDEO_ID",
    "/api/youtube/second-brain",
  ])
    assert.ok(text.includes(`curl "${ORIGIN}${path}"`), path);
  assert.equal(buttons.filter((b) => b === "Copy").length, 4);
  assert.match(text, /Read sync-state \. Keep selection , the list of shared playlists/);
  assert.match(text, /When you turn a playlist off It leaves selection/);
  assert.match(text, /SubSmelt has no sign-in\. Anyone who can reach this address can read every note, shared or not/);
  assert.match(html, /href="https:\/\/github\.com\/azuma24\/subsmelt\/blob\/main\/docs\/second-brain\.md"/);
});

test("with no playlist shared, the guide says how to share one", () => {
  const playlists = [{ ...SERENITY, secondBrainExport: false }, COOKING];
  assert.match(
    guide(seed({ playlists })).text,
    /No playlist is shared yet\. On the YouTube page, turn on Share with knowledge base for a channel, or open a playlist, choose Edit, and turn it on there\./,
  );
});

test("with nothing followed, the guide says to follow a playlist first", () => {
  assert.match(guide(seed({ playlists: [] })).text, /No playlist is followed yet\. Follow a playlist or channel first/);
});

test("a shared playlist whose folder also holds unshared notes is flagged before anyone reads it as files", () => {
  const { text } = guide(seed({ withheld: [ANCHOR] }));
  assert.match(text, /Anchor workshops \/ · 1 note ! This folder also holds notes of a playlist that is not shared\./);
  assert.equal((text.match(/This folder also holds notes/g) ?? []).length, 1);
});

test("a notes folder SubSmelt cannot write to shows as a problem in the guide", () => {
  const { text } = guide(seed({ folder: { path: "/notes", exists: true, writable: false } }));
  assert.match(text, /Notes folder \/notes ! Found, but SubSmelt cannot write to it\./);
});

test("a missing notes folder shows as a problem in the guide", () => {
  const { text } = guide(seed({ folder: { path: "/notes", exists: false, writable: false } }));
  assert.match(text, /Notes folder \/notes ! Not found\. Mount your notes folder here\./);
});

test("while the guide's requests load, what is shared shows as busy, not as empty", () => {
  const { html, text } = guide([]);
  assert.match(html, /aria-label="Shared right now" aria-busy="true"/);
  assert.doesNotMatch(text, /No playlist is/);
});

test("a failed load says so and offers Retry", () => {
  const failed = seed({ syncState: new SeededError("Request failed with status 500") });
  const { text, buttons } = guide(failed);
  assert.match(text, /Could not load what is shared: Request failed with status 500/);
  assert.ok(buttons.includes("Retry"));
});

test("Settings lists the shared playlists as links to their pages, and opens the guide", () => {
  const { html, links, buttons } = renderPage(<YoutubeSharedPlaylists />, seed());
  assert.deepEqual(links, [
    "Anchor workshops Anchor workshops / · 1 note",
    "Serenity talks Serenity talks / · 4 notes",
  ]);
  assert.match(html, /href="\/youtube\?playlist=PLserenity0000000001"/);
  assert.ok(buttons.includes("How other tools read these notes"));
});

test("Settings with nothing shared points to the YouTube page", () => {
  const playlists = [COOKING];
  const { text, links } = renderPage(<YoutubeSharedPlaylists />, seed({ playlists }));
  assert.match(text, /No playlist is shared yet\./);
  assert.deepEqual(links, ["Open YouTube playlists"]);
});

test("Settings shows a failed load with Retry", () => {
  const failed = seed({ syncState: new SeededError("Request failed with status 500") });
  const { text, buttons } = renderPage(<YoutubeSharedPlaylists />, failed);
  assert.match(text, /Could not load what is shared/);
  assert.ok(buttons.includes("Retry"));
});

test("the Notes header says where notes live, how many playlists are shared, and opens the guide", () => {
  const notesPage = (playlists: YoutubePlaylist[]) =>
    renderPage(<NotesPage playlists={playlists} />, seed({ playlists }));
  const shared = notesPage([SERENITY, ANCHOR, COOKING]);
  assert.match(
    shared.text,
    /Each finished video gets a Markdown note in \/notes\. Outside tools can read the notes of the 2 shared playlists\./,
  );
  assert.ok(shared.buttons.includes("How other tools read these notes"));
  assert.match(notesPage([SERENITY]).text, /the 1 shared playlist\./);
  assert.match(notesPage([COOKING]).text, /No playlist is shared with outside tools yet\./);
});

test("the Notes filters read Saved and Not saved, and the page says what each means and how to fix it", () => {
  const { buttons, text, links } = renderPage(<NotesPage playlists={[COOKING]} />, seed({ playlists: [COOKING] }));
  assert.ok(buttons.includes("Saved"));
  assert.ok(buttons.includes("Not saved"));
  assert.match(
    text,
    /Saved notes are in the notes folder\. A note is not saved when the folder is missing or read-only/,
  );
  assert.match(text, /Choose Run again on its video to write it again\./);
  assert.ok(links.includes("Check the notes folder in Settings"));
});
