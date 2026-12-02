import { writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  globalNoSubtitle,
  inheritsEverything,
  resolveFolderSettings,
  type AutomationMode,
  type FolderDefaults,
  type FolderSettings,
  type FolderSettingsEntry,
  type FolderSettingsInput,
  type NoSubtitleChoice,
  type ResolvedFolderSettings,
  type SourceSubtitle,
  type TriState,
} from "../shared/folder-settings.js";
import type { LeftAlone } from "../shared/scan.js";
import { getConfigFilePath, getSetting, getTasks, removeSettings } from "./config.js";
import db from "./db.js";
import { foldLegacyRules, RETIRED_FOLDER_RULE_KEYS } from "./folder-settings-migration.js";
import { errorMessage } from "./errors.js";
import { logger } from "./logger.js";
import { caseKey, resolveMediaSubfolder } from "./media-paths.js";

interface FolderSettingsRow {
  path: string;
  automation: AutomationMode;
  new_only_since: string | null;
  source_kind: "inherit" | "any" | "language";
  source_language: string | null;
  other_languages: number;
  no_subtitle: NoSubtitleChoice;
  extra_task_ids: string;
  without_video: TriState;
  baseline_videos: number;
}

function fromRow(row: FolderSettingsRow): FolderSettingsEntry {
  const source: SourceSubtitle =
    row.source_kind === "language" && row.source_language
      ? { kind: "language", language: row.source_language, otherLanguages: row.other_languages === 1 }
      : { kind: row.source_kind === "any" ? "any" : "inherit" };
  return {
    path: row.path,
    automation: row.automation,
    newOnlySince: row.new_only_since,
    source,
    noSubtitle: row.no_subtitle,
    extraTaskIds: JSON.parse(row.extra_task_ids) as number[],
    withoutVideo: row.without_video,
    baselineVideos: row.baseline_videos,
  };
}

const upsert = db.prepare(`
  INSERT INTO folder_settings
    (path, automation, new_only_since, source_kind, source_language, other_languages, no_subtitle, extra_task_ids, without_video)
  VALUES (@path, @automation, @new_only_since, @source_kind, @source_language, @other_languages, @no_subtitle, @extra_task_ids, @without_video)
  ON CONFLICT (path) DO UPDATE SET
    automation = excluded.automation, new_only_since = excluded.new_only_since, source_kind = excluded.source_kind,
    source_language = excluded.source_language, other_languages = excluded.other_languages,
    no_subtitle = excluded.no_subtitle, extra_task_ids = excluded.extra_task_ids, without_video = excluded.without_video
`);
const insertIfAbsent = db.prepare(`
  INSERT OR IGNORE INTO folder_settings
    (path, automation, new_only_since, source_kind, source_language, other_languages, no_subtitle, extra_task_ids, without_video)
  VALUES (@path, @automation, @new_only_since, @source_kind, @source_language, @other_languages, @no_subtitle, @extra_task_ids, @without_video)
`);
const deleteRecord = db.prepare("DELETE FROM folder_settings WHERE path = ?");
const deleteBaseline = db.prepare("DELETE FROM folder_baseline WHERE folder = ?");
const insertBaselineItem = db.prepare("INSERT OR IGNORE INTO folder_baseline (folder, path_key) VALUES (?, ?)");
const selectBaseline = db.prepare("SELECT path_key FROM folder_baseline WHERE folder = ?").pluck();
const selectRecord = db.prepare("SELECT * FROM folder_settings WHERE path = ?");

function toRow(settings: FolderSettings) {
  return {
    path: settings.path,
    automation: settings.automation,
    new_only_since: settings.newOnlySince,
    source_kind: settings.source.kind,
    source_language: settings.source.kind === "language" ? settings.source.language : null,
    other_languages: settings.source.kind === "language" && settings.source.otherLanguages ? 1 : 0,
    no_subtitle: settings.noSubtitle,
    extra_task_ids: JSON.stringify(settings.extraTaskIds),
    without_video: settings.withoutVideo,
  };
}

let revision = 0;

export function folderSettingsRevision(): number {
  return revision;
}

export function listFolderSettings(): FolderSettingsEntry[] {
  const videoExtensions = getSetting("video_extensions")
    .split(",")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => /^\.[a-z0-9]+$/.test(ext));
  const isVideo = videoExtensions.map(() => "b.path_key LIKE ?").join(" OR ") || "0";
  const rows = db
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM folder_baseline b WHERE b.folder = s.path AND (${isVideo})) AS baseline_videos
       FROM folder_settings s ORDER BY s.path`,
    )
    .all(...videoExtensions.map((ext) => `%${ext}`)) as FolderSettingsRow[];
  return rows.map(fromRow);
}

function ownSettings(folder: string): FolderSettings | undefined {
  const row = selectRecord.get(folder) as Omit<FolderSettingsRow, "baseline_videos"> | undefined;
  return row ? fromRow({ ...row, baseline_videos: 0 }) : undefined;
}

export class FolderOutsideMedia extends Error {}

async function baselineItems(folder: string, mediaDir: string): Promise<string[]> {
  const root = folder === "" ? mediaDir : resolveMediaSubfolder(folder, mediaDir);
  if (root === null) throw new FolderOutsideMedia(`${folder} leads outside the media folder`);
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      caseKey(path.relative(mediaDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")),
    );
}

export async function saveFolderSettings(input: FolderSettingsInput, mediaDir: string): Promise<void> {
  if (inheritsEverything(input)) {
    removeFolderSettings(input.path);
    return;
  }
  const previous = ownSettings(input.path);
  const keepsBaseline = input.automation === "new_only" && previous?.automation === "new_only";
  const items = input.automation === "new_only" && !keepsBaseline ? await baselineItems(input.path, mediaDir) : null;
  const since = keepsBaseline
    ? previous.newOnlySince
    : input.automation === "new_only"
      ? new Date().toISOString()
      : null;
  db.transaction(() => {
    upsert.run(toRow({ ...input, newOnlySince: since }));
    if (keepsBaseline) return;
    deleteBaseline.run(input.path);
    for (const item of items ?? []) insertBaselineItem.run(input.path, item);
  })();
  revision++;
}

export function removeFolderSettings(folder: string): void {
  if (deleteRecord.run(folder).changes > 0) revision++;
}

function folderDefaults(): FolderDefaults {
  return {
    autoTranslate: getSetting("auto_translate") === "1",
    noSubtitle: globalNoSubtitle(getSetting("transcription_missing_subtitle_behavior")),
    withoutVideo: getSetting("translate_without_video") === "on",
  };
}

export interface FolderPolicy {
  at(folder: string): ResolvedFolderSettings;
  leftAlone(item: string): LeftAlone | undefined;
}

export function folderPolicy(mediaDir: string): FolderPolicy {
  const records = new Map(listFolderSettings().map((entry) => [entry.path, entry]));
  const defaults = folderDefaults();
  const resolved = new Map<string, ResolvedFolderSettings>();
  const baselines = new Map<string, Set<string>>();
  const root = path.resolve(mediaDir);
  const at = (folder: string) => {
    let settings = resolved.get(folder);
    if (!settings) {
      settings = resolveFolderSettings(folder, records, defaults);
      resolved.set(folder, settings);
    }
    return settings;
  };
  const baseline = (folder: string) => {
    let items = baselines.get(folder);
    if (!items) {
      items = new Set(selectBaseline.all(folder) as string[]);
      baselines.set(folder, items);
    }
    return items;
  };
  return {
    at,
    leftAlone(item) {
      const relative = path.relative(root, path.resolve(item)).split(path.sep).join("/");
      const automation = at(path.posix.dirname(relative) === "." ? "" : path.posix.dirname(relative)).automation;
      const mode = automation.value;
      const folder = automation.origin.from === "folder" ? automation.origin.path : "";
      if (mode.mode === "manual") return { reason: "manual", folder };
      if (mode.mode === "new_only" && baseline(mode.baselineFolder).has(caseKey(relative))) {
        return { reason: "before_new_only", folder };
      }
      return undefined;
    },
  };
}

const markSeen = db.prepare("INSERT OR IGNORE INTO seen_top_folders (name, seen_at) VALUES (?, ?)");
const selectSeen = db.prepare("SELECT name FROM seen_top_folders").pluck();

export function decidedTopFolders(): Set<string> {
  const decided = new Set(selectSeen.all() as string[]);
  for (const { path: folder } of listFolderSettings()) if (folder && !folder.includes("/")) decided.add(folder);
  return decided;
}

export function markTopFoldersSeen(names: Iterable<string>): void {
  const now = new Date().toISOString();
  db.transaction(() => {
    for (const name of names) markSeen.run(name, now);
  })();
}

export function removeTaskFromFolderSettings(taskId: number): void {
  const records = listFolderSettings().filter((record) => record.extraTaskIds.includes(taskId));
  if (records.length === 0) return;
  db.transaction(() => {
    for (const record of records) {
      const kept = { ...record, extraTaskIds: record.extraTaskIds.filter((id) => id !== taskId) };
      if (inheritsEverything(kept)) deleteRecord.run(record.path);
      else upsert.run(toRow(kept));
    }
  })();
  revision++;
}

function keepFirstBackup(file: string, rules: Record<string, string>): void {
  try {
    writeFileSync(file, `${JSON.stringify(rules, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function migrateLegacyFolderRules(): void {
  const saved = RETIRED_FOLDER_RULE_KEYS.map((key) => getSetting(key));
  if (saved.every((value) => !value || value === "[]")) {
    removeSettings(RETIRED_FOLDER_RULE_KEYS);
    return;
  }
  const backup = `${getConfigFilePath()}.pre-folder-settings.bak`;
  try {
    keepFirstBackup(backup, Object.fromEntries(RETIRED_FOLDER_RULE_KEYS.map((key, index) => [key, saved[index]])));
  } catch (error) {
    logger.error(
      "system",
      `Folder settings: kept the old folder rules, which could not be backed up: ${errorMessage(error)}`,
    );
    return;
  }
  const taskIds = new Set(getTasks().map((task) => task.id));
  const { folders, dropped } = foldLegacyRules(saved[0], saved[1], (id) => taskIds.has(id));
  db.transaction(() => {
    for (const folder of folders) insertIfAbsent.run(toRow(folder));
  })();
  removeSettings(RETIRED_FOLDER_RULE_KEYS);
  logger.info("system", `Moved ${folders.length} folder rules into folder settings. The old rules are in ${backup}`);
  for (const note of dropped) logger.warn("system", `Folder settings: left out the ${note}, which had no effect`);
}

migrateLegacyFolderRules();
