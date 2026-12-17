import assert from "node:assert/strict";
import test from "node:test";
import {
  FOLDER_SORT_LIMIT,
  folderSort,
  parseFolderSorts,
  rememberedFolderSort,
  rememberFolderSort,
  withFolderSort,
} from "./folder-sort-memory";

test("a folder answers with the sort picked in it, and a folder never picked in with none", () => {
  const sorts = withFolderSort(withFolderSort([], "Serenity", "name-desc"), "", "date-asc");
  assert.equal(folderSort(sorts, "Serenity"), "name-desc");
  assert.equal(folderSort(sorts, ""), "date-asc");
  assert.equal(folderSort(sorts, "Serenity/Season 1"), null);
  assert.equal(folderSort(sorts, "AnKor"), null);
});

test("picking again in a folder replaces its sort instead of adding a second", () => {
  const sorts = withFolderSort(withFolderSort([], "Serenity", "name-desc"), "Serenity", "date-desc");
  assert.deepEqual(sorts, [["Serenity", "date-desc"]]);
});

test("folder names with spaces, CJK, plus and percent signs, and digits only, survive storage", () => {
  const folders = ["Sea + 100% 海", "AnKor/第 1 季", "2024", "10", "a%20b"];
  let sorts = parseFolderSorts(null);
  for (const folder of folders) sorts = withFolderSort(sorts, folder, "date-asc");
  const restored = parseFolderSorts(JSON.stringify(sorts));
  assert.deepEqual(
    restored.map(([folder]) => folder),
    folders,
  );
  for (const folder of folders) assert.equal(folderSort(restored, folder), "date-asc");
});

test("past the limit the folder picked in longest ago is forgotten, and a fresh pick keeps its folder", () => {
  let sorts = parseFolderSorts(null);
  for (let index = 0; index < FOLDER_SORT_LIMIT; index++) sorts = withFolderSort(sorts, `Folder ${index}`, "date-asc");
  sorts = withFolderSort(sorts, "Folder 0", "name-desc");
  sorts = withFolderSort(sorts, "Serenity", "date-desc");
  assert.equal(sorts.length, FOLDER_SORT_LIMIT);
  assert.equal(folderSort(sorts, "Folder 0"), "name-desc");
  assert.equal(folderSort(sorts, "Folder 1"), null);
  assert.equal(folderSort(sorts, "Serenity"), "date-desc");
});

test("a stored sort this version does not offer leaves its folder on the default, and the rest stay", () => {
  const sorts = parseFolderSorts(
    JSON.stringify([
      ["YouTube/AI", "upload-desc"],
      ["Serenity", "name-desc"],
    ]),
  );
  assert.equal(folderSort(sorts, "YouTube/AI"), null);
  assert.equal(folderSort(sorts, "Serenity"), "name-desc");
});

test("anything else found in storage reads as nothing remembered", () => {
  for (const raw of [
    "",
    "not json",
    "null",
    "42",
    '{"Serenity":"name-desc"}',
    '[["Serenity"],[1,"name-asc"],"x",null]',
  ])
    assert.deepEqual(parseFolderSorts(raw), [], raw);
});

test("without browser storage nothing is remembered and nothing throws", () => {
  assert.equal(typeof localStorage, "undefined");
  rememberFolderSort("Serenity", "name-desc");
  assert.equal(rememberedFolderSort("Serenity"), null);
});

test("a pick made in another tab since this one last read is kept", (t) => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    },
  });
  t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
  rememberFolderSort("Serenity", "name-desc");
  const [key] = [...store.keys()];
  store.set(key, JSON.stringify([...parseFolderSorts(store.get(key) ?? null), ["AnKor", "date-asc"]]));
  rememberFolderSort("", "date-desc");
  assert.equal(rememberedFolderSort("Serenity"), "name-desc");
  assert.equal(rememberedFolderSort("AnKor"), "date-asc");
  assert.equal(rememberedFolderSort(""), "date-desc");
});
