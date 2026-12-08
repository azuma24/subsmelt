import test from "node:test";
import assert from "node:assert/strict";
import en from "../../../locales/en/translation.json";
import { type Bundle, createI18n } from "../../../i18n";
import { emptyFolderSettings } from "../../../../shared/folder-settings";
import { makeTask } from "../../../test-fixtures";
import { folderList, ownFolderTags } from "./folder-summary";

const t = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } }).t;
const tasks = [
  makeTask({ id: 1, target_lang: "Traditional Chinese", enabled: 1 }),
  makeTask({ id: 2, target_lang: "Japanese", enabled: 0 }),
];
const labels = (record: Parameters<typeof ownFolderTags>[0]) =>
  ownFolderTags(record, tasks, t, "en").map((tag) => tag.label);

test("a folder that sets nothing of its own has no tags", () => {
  assert.deepEqual(labels(emptyFolderSettings("Movies")), []);
});

test("each choice a folder sets becomes one short tag, what runs on its own first", () => {
  const tags = ownFolderTags(
    {
      ...emptyFolderSettings("Movies"),
      automation: "new_only",
      source: { kind: "language", language: "eng", otherLanguages: true },
      noSubtitle: "ask",
      extraTaskIds: [2],
      withoutVideo: "on",
    },
    tasks,
    t,
    "en",
  );

  assert.deepEqual(
    tags.map((tag) => tag.label),
    [
      "New files only",
      "Source: English, then any language",
      "No subtitle: Do nothing",
      "Also into: Japanese",
      "Without a video: Translate",
    ],
  );
  assert.deepEqual(
    tags.map((tag) => tag.emphasis),
    [true, false, false, false, false],
  );
});

test("a manual folder and one that takes any subtitle read as such", () => {
  assert.deepEqual(labels({ ...emptyFolderSettings("Shows"), automation: "manual", source: { kind: "any" } }), [
    "Manual only",
    "Source: any subtitle",
  ]);
});

test("folder lists name up to three folders, then say how many more", () => {
  assert.equal(folderList(["Movies"], t, "en"), "Movies");
  assert.equal(folderList(["japanese", "Serenity"], t, "en"), "japanese and Serenity");
  assert.equal(folderList(["", "downloads/subtitles"], t, "en"), "Whole library and downloads/subtitles");
  assert.equal(folderList(["a", "b", "c", "d", "e"], t, "en"), "a, b, c, and 2 more");
});
