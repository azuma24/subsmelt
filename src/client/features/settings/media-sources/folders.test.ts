import test from "node:test";
import assert from "node:assert/strict";
import { isScanned, parseFolders, serializeFolders, toggleScanned, type ScanMode } from "./model.js";

test("folder lists round-trip as a JSON array so names may contain commas", () => {
  const folders = ["Movies, Classics", "Shows/Season 1", "Anime"];
  const raw = serializeFolders(folders);
  assert.equal(raw, '["Movies, Classics","Shows/Season 1","Anime"]');
  assert.deepEqual(parseFolders(raw), folders);
});

test("serializing drops duplicates and blanks", () => {
  assert.equal(serializeFolders(["a", "", "a", "b"]), '["a","b"]');
  assert.equal(serializeFolders([]), "[]");
});

test("the legacy comma list still parses", () => {
  assert.deepEqual(parseFolders("Movies, Shows ,,Anime"), ["Movies", "Shows", "Anime"]);
  assert.deepEqual(parseFolders(""), []);
});

test("a malformed JSON array falls back to the comma list", () => {
  assert.deepEqual(parseFolders('["Movies", "Shows'), ['["Movies"', '"Shows']);
});

const scope = (mode: ScanMode, selected: string[] = [], excluded: string[] = []) => ({ mode, selected, excluded });

test("a top-level folder is scanned unless excluded, and only when selected in selected mode", () => {
  assert.equal(isScanned(scope("recursive"), "Movies"), true);
  assert.equal(isScanned(scope("recursive", [], ["Movies"]), "Movies"), false);
  assert.equal(isScanned(scope("selected", ["Movies"]), "Movies"), true);
  assert.equal(isScanned(scope("selected", ["Movies/Old"]), "Movies"), false);
  assert.equal(isScanned(scope("root_only", ["Movies"]), "Movies"), false);
});

test("Scanned excludes or allows a folder in recursive mode", () => {
  assert.deepEqual(toggleScanned(scope("recursive", [], ["Movies/Old"]), "Movies"), {
    scan_exclude_folders: '["Movies"]',
  });
  assert.deepEqual(toggleScanned(scope("recursive", [], ["Movies", "Anime"]), "Movies"), {
    scan_exclude_folders: '["Anime"]',
  });
});

test("Scanned selects or unselects a folder in selected mode", () => {
  assert.deepEqual(toggleScanned(scope("selected", ["Anime"]), "Movies"), { scan_folders: '["Anime","Movies"]' });
  assert.deepEqual(toggleScanned(scope("selected", ["Anime", "Movies"]), "Movies"), { scan_folders: '["Anime"]' });
  assert.deepEqual(toggleScanned(scope("selected", ["Movies"], ["Movies"]), "Movies"), { scan_exclude_folders: "[]" });
});
