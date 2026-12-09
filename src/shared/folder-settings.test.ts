import assert from "node:assert/strict";
import test from "node:test";
import {
  emptyFolderSettings,
  folderDefaultsFrom,
  type FolderSettings,
  type FolderSettingsInput,
  inheritsEverything,
  overridingFolders,
  parseFolderSettingsInput,
  qualityOptionsOf,
  resolveFolderSettings,
} from "./folder-settings.js";

const GLOBAL = { transcript_cleanup: "0", quality_checks: "1", review_pass: "flag" };
const defaults = folderDefaultsFrom(GLOBAL);

const records = (...entries: Partial<FolderSettingsInput>[]) =>
  new Map<string, FolderSettings>(
    entries.map((entry) => {
      const record = { ...emptyFolderSettings(entry.path ?? ""), ...entry, newOnlySince: null };
      return [record.path, record];
    }),
  );

const CHAIN = ["Movies", "Movies/Classics", "Movies/Classics/1950s"] as const;

const OPTIONS = [
  { key: "transcriptCleanup", global: false, values: ["on", "off", "on"], resolved: [true, false, true] },
  { key: "qualityChecks", global: true, values: ["off", "on", "off"], resolved: [false, true, false] },
  { key: "reviewPass", global: "flag", values: ["fix", "off", "flag"], resolved: ["fix", "off", "flag"] },
] as const;

for (const option of OPTIONS) {
  test(`${option.key} comes from the nearest folder that sets it, then the global setting`, () => {
    const deepest = CHAIN[2];
    const at = (...set: number[]) =>
      resolveFolderSettings(
        deepest,
        records(...set.map((level) => ({ path: CHAIN[level], [option.key]: option.values[level] }))),
        defaults,
      )[option.key];

    assert.deepEqual(at(), { value: option.global, origin: { from: "global" } });
    assert.deepEqual(at(0), { value: option.resolved[0], origin: { from: "folder", path: "Movies" } });
    assert.deepEqual(at(0, 1), { value: option.resolved[1], origin: { from: "folder", path: "Movies/Classics" } });
    assert.deepEqual(at(0, 1, 2), {
      value: option.resolved[2],
      origin: { from: "folder", path: "Movies/Classics/1950s" },
    });
  });
}

test("a folder's quality options are plain values a job can run with", () => {
  const resolved = resolveFolderSettings("YouTube/Talks", records({ path: "YouTube", reviewPass: "off" }), defaults);
  assert.deepEqual(qualityOptionsOf(resolved), { transcriptCleanup: false, qualityChecks: true, reviewPass: "off" });
});

test("settings that never set the options read as their shipped defaults", () => {
  assert.deepEqual(qualityOptionsOf(resolveFolderSettings("Movies", new Map(), folderDefaultsFrom({}))), {
    transcriptCleanup: false,
    qualityChecks: false,
    reviewPass: "off",
  });
});

test("a folder that only turns an option off keeps its own settings", () => {
  assert.equal(inheritsEverything(emptyFolderSettings("YouTube")), true);
  assert.equal(inheritsEverything({ ...emptyFolderSettings("YouTube"), reviewPass: "off" }), false);
  assert.equal(inheritsEverything({ ...emptyFolderSettings("YouTube"), qualityChecks: "off" }), false);
  assert.equal(inheritsEverything({ ...emptyFolderSettings("YouTube"), transcriptCleanup: "off" }), false);
});

test("folder settings saved without the quality options inherit them", () => {
  const parsed = parseFolderSettingsInput({
    path: "Anchor",
    automation: "manual",
    source: { kind: "inherit" },
    noSubtitle: "inherit",
    extraTaskIds: [],
    withoutVideo: "inherit",
  });
  assert.deepEqual(parsed.ok && parsed.value, {
    ...emptyFolderSettings("Anchor"),
    automation: "manual",
  });
});

test("folder settings refuse a quality option they do not know", () => {
  const body = { ...emptyFolderSettings("Anchor") };
  assert.equal(parseFolderSettingsInput({ ...body, reviewPass: "rewrite" }).ok, false);
  assert.equal(parseFolderSettingsInput({ ...body, qualityChecks: true }).ok, false);
  assert.equal(parseFolderSettingsInput({ ...body, transcriptCleanup: "inherit", reviewPass: "fix" }).ok, true);
});

test("the folders that override each quality option are counted apart", () => {
  const overrides = overridingFolders(
    records(
      { path: "Movies", reviewPass: "fix", qualityChecks: "on" },
      { path: "YouTube", reviewPass: "off" },
      { path: "Serenity", automation: "manual" },
    ).values(),
  );
  assert.deepEqual(overrides.reviewPass, ["Movies", "YouTube"]);
  assert.deepEqual(overrides.qualityChecks, ["Movies"]);
  assert.deepEqual(overrides.transcriptCleanup, []);
});
