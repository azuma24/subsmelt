import test from "node:test";
import assert from "node:assert/strict";
import { emptyFolderSettings } from "../../../shared/folder-settings";
import { renderPage } from "../../test-render";
import { makeTask, makeYoutubePlaylist } from "../../test-fixtures";
import { FolderSettingsDrawer } from "./FolderSettingsDrawer";

test("a folder's extra languages leave out a restored task with no language and say where to give it one", () => {
  const page = renderPage(<FolderSettingsDrawer target={{ folder: "Movies" }} onClose={() => {}} />, [
    [["settings"], { _media_dir: "/media" }],
    [["folder-settings"], { folders: [] }],
    [
      ["tasks"],
      [
        makeTask({ id: 1, target_lang: "French", lang_code: "fra" }),
        makeTask({ id: 2, target_lang: "Dutch", lang_code: "nld", enabled: 0 }),
        makeTask({ id: 4, target_lang: "Restored task 4 (qqq)", lang_code: "qqq", enabled: 0, restored: 1 }),
      ],
    ],
  ]);

  const checkboxes = Array.from(page.html.matchAll(/<input type="checkbox"[^>]*\/>([^<]+)<\/label>/g), (m) => m[1]);
  assert.deepEqual(checkboxes, ["Dutch"]);
  assert.match(page.text, /Restored task 4 \(qqq\)/);
  assert.match(page.html, /href="\/settings\/languages"/);
});

const optionsOf = (html: string, label: string) => {
  const select = new RegExp(`<label[^>]*>${label}<select[^>]*>(.*?)</select>`).exec(html)?.[1] ?? "";
  return Array.from(select.matchAll(/<option value="([^"]+)"( selected="")?>([^<]+)<\/option>/g), (m) =>
    m[2] ? `[${m[3]}]` : m[3],
  );
};

test("a subfolder offers each translation extra as its parent folder or the global settings set it", () => {
  const movies = { ...emptyFolderSettings("Movies"), reviewPass: "fix", newOnlySince: null, baselineVideos: 0 };
  const classics = {
    ...emptyFolderSettings("Movies/Classics"),
    qualityChecks: "off",
    newOnlySince: null,
    baselineVideos: 0,
  };
  const page = renderPage(<FolderSettingsDrawer target={{ folder: "Movies/Classics" }} onClose={() => {}} />, [
    [["settings"], { _media_dir: "/media", quality_checks: "1", review_pass: "flag" }],
    [["folder-settings"], { folders: [movies, classics] }],
    [["tasks"], []],
  ]);

  assert.deepEqual(optionsOf(page.html, "Transcript Cleanup"), ["[Same as global settings: Off]", "On", "Off"]);
  assert.deepEqual(optionsOf(page.html, "Subtitle quality checks"), ["Same as global settings: On", "On", "[Off]"]);
  assert.deepEqual(optionsOf(page.html, "Translation review"), [
    "[Same as Movies: Flag and fix]",
    "Off",
    "Flag",
    "Flag and fix",
  ]);
  assert.match(page.html, /href="\/settings\?section=engine"/);
});

test("only the exact YouTube download folder offers the playlist's own source and target languages", () => {
  const playlist = makeYoutubePlaylist({
    id: "PL1",
    title: "Talks",
    folder: "Café/Talks",
    captions: "creator_source",
    subtitleTaskIds: [2],
  });
  const open = (folder: string) =>
    renderPage(<FolderSettingsDrawer target={{ folder }} onClose={() => {}} />, [
      [["settings"], { youtube_download_dir: "/My//Videos/" }],
      [["folder-settings"], { folders: [] }],
      [["youtube", "playlists"], { playlists: [playlist] }],
      [
        ["tasks"],
        [
          makeTask({ id: 1, target_lang: "French", lang_code: "fra" }),
          makeTask({ id: 2, target_lang: "Dutch", lang_code: "nld", enabled: 0 }),
        ],
      ],
    ]);
  const page = open("My/Videos/Cafe\u0301/Talks");
  assert.match(page.html, /value="creator_source" selected=""/);
  assert.doesNotMatch(page.text, /Applies to this folder and its subfolders/);
  assert.match(page.html, /checked=""\/>Dutch/);
  assert.doesNotMatch(page.html, /checked=""\/>French|name="automation"/);
  assert.match(page.text, /Subtitle quality checks/);
  for (const folder of ["My/Videos/Café", "My/Videos/Café/Talks/Extra", "My/Videos2/Café/Talks"]) {
    const other = open(folder);
    assert.match(other.html, /name="automation"/);
    assert.doesNotMatch(other.text, /Translate from creator subtitles/);
  }
});
