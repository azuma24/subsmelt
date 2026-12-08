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
import { caseKey, resolveMediaSubfolder, VIDEO_EXTENSIONS } from "./media-paths.js";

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

const COLUMNS = `path, automation, new_only_since, source_kind, source_language, other_languages, no_subtitle, without_video,
  (SELECT json_group_array(task_id) FROM (SELECT task_id FROM folder_tasks t WHERE t.folder = s.path ORDER BY task_id)) AS extra_task_ids`;
const upsertRecord = db.prepare(`
  INSERT INTO folder_settings
    (path, automation, new_only_since, source_kind, source_language, other_languages, no_subtitle, without_video)
  VALUES (@path, @automation, @new_only_since, @source_kind, @source_language, @other_languages, @no_subtitle, @without_video)
  ON CONFLICT (path) DO UPDATE SET
    automation = excluded.automation, new_only_since = excluded.new_only_since, source_kind = excluded.source_kind,
    source_language = excluded.source_language, other_languages = excluded.other_languages,
    no_subtitle = excluded.no_subtitle, without_video = excluded.without_video
`);
const insertRecordIfAbsent = db.prepare(`
  INSERT OR IGNORE INTO folder_settings
    (path, automation, new_only_since, source_kind, source_language, other_languages, no_subtitle, without_video)
  VALUES (@path, @automation, @new_only_since, @source_kind, @source_language, @other_languages, @no_subtitle, @without_video)
`);
const deleteTaskLinks = db.prepare("DELETE FROM folder_tasks WHERE folder = ?");
// A task id with no task is left out, as deleting a task takes it off.
const insertTaskLink = db.prepare(
  "INSERT OR IGNORE INTO folder_tasks (folder, task_id) SELECT ?, id FROM tasks WHERE id = ?",
);

function linkTasks(settings: FolderSettings): void {
  deleteTaskLinks.run(settings.path);
  for (const taskId of settings.extraTaskIds) insertTaskLink.run(settings.path, taskId);
}

function upsert(settings: FolderSettings): void {
  upsertRecord.run(toRow(settings));
  linkTasks(settings);
}

function insertIfAbsent(settings: FolderSettings): void {
  if (insertRecordIfAbsent.run(toRow(settings)).changes > 0) linkTasks(settings);
}
const deleteRecord = db.prepare("DELETE FROM folder_settings WHERE path = ?");
const deleteBaseline = db.prepare("DELETE FROM folder_baseline WHERE folder = ?");
const insertBaselineItem = db.prepare("INSERT OR IGNORE INTO folder_baseline (folder, path_key) VALUES (?, ?)");
const selectBaseline = db.prepare("SELECT path_key FROM folder_baseline WHERE folder = ?").pluck();
const selectRecord = db.prepare(`SELECT ${COLUMNS} FROM folder_settings s WHERE path = ?`);

function toRow(settings: FolderSettings) {
  return {
    path: settings.path,
    automation: settings.automation,
    new_only_since: settings.newOnlySince,
    source_kind: settings.source.kind,
    source_language: settings.source.kind === "language" ? settings.source.language : null,
    other_languages: settings.source.kind === "language" && settings.source.otherLanguages ? 1 : 0,
    no_subtitle: settings.noSubtitle,
    without_video: settings.withoutVideo,
  };
}

let revision = 0;

export function folderSettingsRevision(): number {
  return revision;
}

export function listFolderSettings(): FolderSettingsEntry[] {
  const videoExtensions = [...VIDEO_EXTENSIONS];
  const isVideo = videoExtensions.map(() => "b.path_key LIKE ?").join(" OR ") || "0";
  const rows = db
    .prepare(
      `SELECT ${COLUMNS}, (SELECT COUNT(*) FROM folder_baseline b WHERE b.folder = s.path AND (${isVideo})) AS baseline_videos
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
    upsert({ ...input, newOnlySince: since });
    if (keepsBaseline) return;
    deleteBaseline.run(input.path);
    for (const item of items ?? []) insertBaselineItem.run(input.path, item);
  })();
  revision++;
}

export function removeFolderSettings(folder: string): void {
  if (deleteRecord.run(folder).changes > 0) revision++;
}

const selectUnder = db
  .prepare("SELECT path FROM folder_settings WHERE path = ? OR substr(path, 1, length(?) + 1) = ? || '/'")
  .pluck();
const renameRecord = db.prepare("UPDATE folder_settings SET path = ? WHERE path = ?");
const renameTaskLinks = db.prepare("UPDATE folder_tasks SET folder = ? WHERE folder = ?");
const renameBaseline = db.prepare("UPDATE folder_baseline SET folder = ? WHERE folder = ?");
const renameBaselineItems = db.prepare(
  "UPDATE folder_baseline SET path_key = ? || substr(path_key, length(?) + 1) WHERE substr(path_key, 1, length(?) + 1) = ? || '/'",
);

export function moveFolderSettings(from: string, to: string): void {
  const folders = selectUnder.all(from, from, from) as string[];
  db.pragma("defer_foreign_keys = ON");
  for (const folder of folders) {
    const target = to + folder.slice(from.length);
    renameRecord.run(target, folder);
    renameTaskLinks.run(target, folder);
    renameBaseline.run(target, folder);
  }
  renameBaselineItems.run(to, from, from, from);
  if (folders.length > 0) revision++;
}

function folderDefaults(): FolderDefaults {
  return {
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

/** A folder whose only own choice was a task just deleted now inherits everything, so it has no record. */
export function dropFolderSettingsThatInheritEverything(): void {
  const records = listFolderSettings().filter(inheritsEverything);
  if (records.length === 0) return;
  db.transaction(() => {
    for (const record of records) deleteRecord.run(record.path);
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
    for (const folder of folders) insertIfAbsent(folder);
  })();
  removeSettings(RETIRED_FOLDER_RULE_KEYS);
  logger.info("system", `Moved ${folders.length} folder rules into folder settings. The old rules are in ${backup}`);
  for (const note of dropped) logger.warn("system", `Folder settings: left out the ${note}, which had no effect`);
}

migrateLegacyFolderRules();
