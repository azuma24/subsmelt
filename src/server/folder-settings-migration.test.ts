import assert from "node:assert/strict";
import test from "node:test";
import { emptyFolderSettings, resolveFolderSettings, type FolderDefaults } from "../shared/folder-settings.js";
import { foldLegacyRules } from "./folder-settings-migration.js";

type Tri = "inherit" | "on" | "off";
interface OldDirectoryRule {
  id: string;
  path: string;
  enabled: boolean;
  translateWithoutVideo: Tri;
  taskIds: number[];
}
interface OldIntakeRule {
  path: string;
  language: string;
  fallback: "off" | "transcribe" | "transcribe_and_translate";
  otherLanguages?: boolean;
}

const under = (dir: string, rulePath: string) => rulePath === "" || dir === rulePath || dir.startsWith(`${rulePath}/`);

function oldDirectoryRule(dir: string, rules: OldDirectoryRule[], globalWithoutVideo: boolean) {
  const matching = rules.filter((r) => r.enabled && under(dir, r.path)).sort((a, b) => b.path.length - a.path.length);
  const decided = matching.find((r) => r.translateWithoutVideo !== "inherit");
  const extra: number[] = [];
  for (const r of matching) for (const id of r.taskIds) if (!extra.includes(id)) extra.push(id);
  return { withoutVideo: decided ? decided.translateWithoutVideo === "on" : globalWithoutVideo, extra: extra.sort() };
}

function oldIntake(
  dir: string,
  rules: OldIntakeRule[],
  globalMissing: "ask" | "transcribe" | "transcribe_and_translate",
) {
  const rule = [...rules].sort((a, b) => b.path.length - a.path.length).find((r) => under(dir, r.path));
  if (!rule) return { source: null, whenMissing: globalMissing };
  return {
    source: { language: rule.language, otherLanguages: rule.otherLanguages === true },
    whenMissing: rule.fallback === "off" ? "ask" : rule.fallback,
  };
}

const anyTask = () => true;
const directoryRules: OldDirectoryRule[] = [
  { id: "root", path: "", enabled: true, translateWithoutVideo: "inherit", taskIds: [7] },
  { id: "anime", path: "Anime", enabled: true, translateWithoutVideo: "on", taskIds: [2] },
  { id: "anime-again", path: "Anime", enabled: true, translateWithoutVideo: "off", taskIds: [3] },
  { id: "jp", path: "Anime/JP", enabled: true, translateWithoutVideo: "inherit", taskIds: [4, 2] },
  { id: "off", path: "Anime/JP/Old", enabled: false, translateWithoutVideo: "off", taskIds: [9] },
  { id: "serenity", path: "Serenity", enabled: true, translateWithoutVideo: "off", taskIds: [] },
];
const intakeRules: OldIntakeRule[] = [
  { path: "Anime", language: "ja", fallback: "off" },
  { path: "Anime/JP/Extras", language: "en", fallback: "transcribe_and_translate", otherLanguages: true },
  { path: "Anchor", language: "en", fallback: "transcribe" },
  { path: "Anchor", language: "fr", fallback: "off" },
];
const folders = [
  "",
  "Anime",
  "Anime/JP",
  "Anime/JP/Old",
  "Anime/JP/Extras",
  "Anime/JP/Extras/Disc 2",
  "Anime/KR",
  "Anchor",
  "Anchor/Season 1",
  "Serenity",
  "Serenity/Specials",
  "Movies",
];

for (const globals of [
  { withoutVideo: false, missing: "ask" as const },
  { withoutVideo: true, missing: "transcribe" as const },
  { withoutVideo: false, missing: "transcribe_and_translate" as const },
]) {
  test(`migrated rules decide every folder as the old rules did (videoless ${globals.withoutVideo}, missing ${globals.missing})`, () => {
    const { folders: migrated } = foldLegacyRules(JSON.stringify(directoryRules), JSON.stringify(intakeRules), anyTask);
    const records = new Map(migrated.map((record) => [record.path, record]));
    const defaults: FolderDefaults = {
      noSubtitle: globals.missing,
      withoutVideo: globals.withoutVideo,
      transcriptCleanup: false,
      qualityChecks: false,
      reviewPass: "off",
    };
    for (const folder of folders) {
      const resolved = resolveFolderSettings(folder, records, defaults);
      const oldDir = oldDirectoryRule(folder, directoryRules, globals.withoutVideo);
      const oldSource = oldIntake(folder, intakeRules, globals.missing);
      const source = resolved.source.value;
      assert.deepEqual(
        {
          withoutVideo: resolved.withoutVideo.value,
          extra: resolved.extraTasks.map((entry) => entry.taskId).sort(),
          source:
            source.kind === "language" ? { language: source.language, otherLanguages: source.otherLanguages } : null,
          whenMissing: resolved.noSubtitle.value,
          automation: resolved.automation.value,
        },
        { ...oldDir, ...oldSource, automation: { mode: "follow" } },
        folder || "(media folder)",
      );
    }
  });
}

test("the fold drops disabled and duplicate rules, names them, and keeps no record that sets nothing", () => {
  const { folders: migrated, dropped } = foldLegacyRules(
    JSON.stringify([
      ...directoryRules,
      { id: "empty", path: "Nothing", enabled: true, translateWithoutVideo: "inherit", taskIds: [] },
    ]),
    JSON.stringify(intakeRules),
    anyTask,
  );
  assert.deepEqual(migrated.map((record) => record.path).sort(), [
    "",
    "Anchor",
    "Anime",
    "Anime/JP",
    "Anime/JP/Extras",
    "Serenity",
  ]);
  assert.deepEqual(dropped, ['disabled directory rule for "Anime/JP/Old"', 'second subtitle source rule for "Anchor"']);
  assert.deepEqual(
    migrated.find((record) => record.path === "Anime"),
    {
      ...emptyFolderSettings("Anime"),
      newOnlySince: null,
      source: { kind: "language", language: "ja", otherLanguages: false },
      noSubtitle: "ask",
      extraTaskIds: [2, 3],
      withoutVideo: "on",
    },
  );
});

test("unreadable saved rules fold to nothing", () => {
  assert.deepEqual(foldLegacyRules("not json", "{}", anyTask), { folders: [], dropped: [] });
});
