import test from "node:test";
import assert from "node:assert/strict";
import { emptyFolderSettings, type FolderSettingsEntry } from "../../../../shared/folder-settings";
import type { FolderNode } from "../../../../shared/scan";
import type { HeldFolder } from "../../../../shared/scan-hold";
import { renderPage, SeededError, type QuerySeed } from "../../../test-render";
import { SourcesSection } from "./SourcesSection";

const TREE_KEY = ["library", "folder-tree"];

const folder = (path: string, videos: number, children: FolderNode[] = []): FolderNode => ({
  name: path.split("/").pop() ?? path,
  path,
  counts: { videos, subtitles: videos, pendingJobs: 0, completeJobs: 0, errorJobs: 0 },
  children,
});

const library = folder("", 0, [
  folder("Movies", 2265),
  folder("downloads", 12, [folder("downloads/subtitles", 0)]),
  folder("Anime", 40),
  folder("japanese", 3),
  folder("Serenity", 7),
]);

const record = (patch: Partial<FolderSettingsEntry> & { path: string }): FolderSettingsEntry => ({
  ...emptyFolderSettings(patch.path),
  newOnlySince: null,
  baselineVideos: 0,
  ...patch,
});

const records = [
  record({
    path: "Movies",
    automation: "new_only",
    newOnlySince: "2026-11-30T10:00:00.000Z",
    baselineVideos: 2265,
    source: { kind: "language", language: "eng", otherLanguages: true },
    noSubtitle: "ask",
  }),
  record({ path: "downloads/subtitles", withoutVideo: "on" }),
];

const newFolder: HeldFolder = {
  folder: "Anime",
  reason: "new_folder",
  translations: 80,
  transcriptions: 0,
  notice: "shown",
};

const ignore = () => {};

const render = ({
  tree = { root: library } as unknown,
  folders = records,
  settings = {},
}: {
  tree?: unknown;
  folders?: FolderSettingsEntry[];
  settings?: Record<string, unknown>;
} = {}) => {
  const values = { _media_dir: "/media", ...settings };
  const seed: QuerySeed = [
    [["settings"], values],
    [["tasks"], []],
    [["watcher-status"], { running: true, pollIntervalMinutes: 30, nextScanAt: null }],
    [["folder-settings"], { folders }],
    [["scan-hold"], { limit: 50, folders: [newFolder] }],
    ...(tree === null ? [] : [[TREE_KEY, tree] as const]),
  ];
  return renderPage(<SourcesSection settings={values} updateAndSave={ignore} saveScan={async () => null} />, seed);
};

test("a folder card shows what its own settings change, a Scanned switch and Folder settings", () => {
  const page = render();

  assert.ok(page.headings.includes("Media folders"));
  assert.ok(page.text.includes("5 top-level folders under /media"), page.text);
  assert.ok(page.text.includes("Movies /media/Movies 2,265 videos · 2,265 subtitles"));
  for (const tag of [
    "Automation: new files only, since [^<]+",
    "Source: English, then any language",
    "No subtitle: Ask me",
  ]) {
    assert.match(page.html, new RegExp(`<li[^>]*>${tag}</li>`));
  }
  assert.match(page.html, /<input type="checkbox" switch=""[^>]*checked=""[^>]*>Scanned<\/label>/);
  assert.ok(page.buttons.includes("Folder settings"));
});

test("an undecided new folder is held until someone chooses, with Choose…", () => {
  const page = render();

  assert.ok(page.text.includes("Anime /media/Anime 40 videos · 40 subtitles New folder · held until you choose"));
  assert.ok(page.buttons.includes("Choose…"));
});

test("folders that follow the global settings fold into one line with Show all", () => {
  const page = render();

  assert.ok(page.text.includes("downloads, japanese, and Serenity follow global settings."), page.text);
  assert.ok(page.buttons.includes("Show all 5"));
  assert.ok(!page.headings.includes("japanese"));
});

test("with no folder of its own, a short list shows every card doing what the defaults say", () => {
  const page = render({
    tree: { root: folder("", 0, [folder("Movies", 1)]) },
    folders: [],
  });

  assert.ok(page.text.includes("1 top-level folder under /media"));
  assert.ok(
    page.text.includes("Movies /media/Movies 1 video · 1 subtitle Automation: auto-translates new subtitles"),
    page.text,
  );
  assert.ok(!page.buttons.some((label) => label.startsWith("Show all")));
});

test("an excluded folder's Scanned switch is off, and a folder with an excluded subfolder says so", () => {
  const page = render({ settings: { scan_exclude_folders: JSON.stringify(["Movies", "Anime/Old"]) } });

  assert.match(page.html, /<input type="checkbox" switch=""(?![^>]*checked)[^>]*>Scanned<\/label>/);
  assert.ok(page.text.includes("Some subfolders are skipped."), page.text);
});

test("Automation comes first, with the scan schedule", () => {
  const page = render({ settings: { auto_scan_interval: "30" } });

  assert.equal(page.headings[0], "Automation");
  assert.ok(page.text.includes("Scan for new files"), page.text);
  assert.match(page.html, /<option value="30" selected="">Every 30 minutes<\/option>/);
});

test("a schedule the menu does not list stays selected, and a paused one says it will not run", () => {
  const page = render({ settings: { auto_scan_interval: "45", watcher_paused: "1" } });

  assert.match(page.html, /<option value="45" selected="">Every 45 minutes<\/option>/);
  assert.ok(page.text.includes("Monitoring is paused, so scheduled scans don't run."));
});

test("the defaults name the folders that override them", () => {
  const page = render();

  assert.ok(page.text.includes("When a video has no subtitle Overridden in 1 folder (Movies)"), page.text);
  assert.ok(page.text.includes("Hold a scan that would start more than"));
  assert.ok(page.text.includes("Applies to each top-level folder, the Scan button included."));
});

test("subfolders with their own settings are listed, and any folder can be opened", () => {
  const page = render({
    folders: [...records, record({ path: "", noSubtitle: "transcribe" })],
  });

  assert.ok(
    page.text.includes("Subfolders with their own settings · 2 (downloads/subtitles and Whole library)"),
    page.text,
  );
  assert.ok(page.text.includes("downloads/subtitles Without a video: Translate"));
  assert.ok(page.text.includes("Whole library No subtitle: Transcribe"));
  assert.match(page.html, /<option value="downloads\/subtitles">downloads\/subtitles<\/option>/);
  assert.ok(page.buttons.includes("Open folder settings"));
});

test("the rarer settings sit in one exclusive accordion, the old rule editors gone", () => {
  const page = render();

  assert.equal(page.html.match(/<details name="sources-more"/g)?.length, 4);
  assert.ok(page.text.includes("Subtitles inside videos · Used when needed"));
  assert.ok(!page.text.includes("Scan Mode"));
  assert.ok(page.text.includes("Library watcher · Watcher active · Polling every 30 min"));
  assert.ok(page.text.includes("Scan profiles"));
  assert.ok(!page.text.includes("Directory Rules"));
  assert.ok(!page.text.includes("Subtitle source selection"));
  assert.ok(!page.buttons.includes("Rules"));
});

test("while folders load, placeholder cards stand in and say what is happening", () => {
  const page = render({ tree: null });

  assert.ok(page.text.includes("Detecting folders…"));
  assert.match(page.html, /<ul aria-hidden="true"/);
});

test("a failed folder read says what failed and offers Retry", () => {
  const page = render({ tree: new SeededError("EACCES: /media") });

  assert.match(page.html, /role="alert"/);
  assert.ok(page.text.includes("Could not read the media folders: EACCES: /media"));
  assert.ok(page.buttons.includes("Retry"));
});

test("an empty media folder says what the list is for and offers Refresh", () => {
  const page = render({ tree: { root: folder("", 0) } });

  assert.ok(page.text.includes("No mounted folders were detected under /media."));
  assert.ok(page.text.includes("Each top-level folder gets a card here"));
  assert.ok(page.buttons.includes("Refresh"));
});

test("the languages to extract are named back, and the group says when scans extract", () => {
  const page = render({ settings: { embedded_languages: "eng, zh-Hant", embedded_scan_extract: "1" } });

  assert.ok(page.text.includes("Subtitles inside videos · Extracted during scans"), page.text);
  assert.ok(page.text.includes("English, Traditional Chinese. The first is preferred to translate from."), page.text);
  assert.ok(render({ settings: { embedded_subtitles: "0" } }).text.includes("Subtitles inside videos · Not used"));
});
