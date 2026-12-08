import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import { makeTask } from "../../test-fixtures";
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
