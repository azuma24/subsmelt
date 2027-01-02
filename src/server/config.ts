import fs from "node:fs";
import path from "node:path";
import { connectionsFromSingleConnectionSettings, DEFAULT_CONNECTIONS } from "./connections.js";
import { standardizeTasks, standardTaskLangCode, taskTargetLanguage, type PreferredChinese } from "./language-codes.js";
import { logger } from "./logger.js";
import { setLogSecretSource } from "./log-redaction.js";
import { namedSpeechSettings, speechConnection, storedSpeechSettings } from "./speech-settings.js";
import { SECRET_SETTING_KEYS } from "../shared/settings.js";
import { LEMONADE_DEFAULT_MODEL } from "../shared/transcription.js";
import type { TranslationTask } from "../shared/tasks.js";
import { errorMessage } from "./errors.js";
import { RETIRED_FOLDER_RULE_KEYS } from "./folder-settings-migration.js";
import db, { moveTaskJobsToNewLanguage } from "./db.js";
import {
  applyListTables,
  legacyListsOf,
  listTablesApplied,
  reserveTaskIds,
  type LegacyLists,
  type ListTablesReport,
} from "./migrate-list-tables.js";
import { taskOutputName } from "./output-names.js";
import { hasForeignKey } from "./table-rebuild.js";
import {
  checkRoomToUpgrade,
  NotEnoughDiskSpace,
  withinDiskSpace,
  compactAfterUpgrade,
  configMatchesNewestCopy,
  keepRollbackPoint,
  takeRollbackPoint,
  type RollbackPoint,
} from "./upgrade-rollback.js";

const CONFIG_DIR = process.env.CONFIG_DIR || "./config";
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
const CONFIG_BACKUP_DIR = path.join(CONFIG_DIR, "config-backups");
/** How many earlier versions of config.json a save keeps in CONFIG_BACKUP_DIR. */
export const CONFIG_BACKUP_COUNT = 10;

fs.mkdirSync(CONFIG_DIR, { recursive: true });

// --- Schema ---

export type { TranslationTask };

interface ConfigData {
  settings: Record<string, string>;
}

export const AUTO_SOURCE_LANGUAGE = "Automatic";
export const DEFAULT_OUTPUT_PATTERN = "{{name}}.{{lang_code}}.srt";

// --- Defaults ---

const DEFAULT_SETTINGS: Record<string, string> = {
  // JSON array of LlmConnection. llm_mode: single | fallback | parallel.
  llm_connections: JSON.stringify(DEFAULT_CONNECTIONS),
  llm_mode: "single",
  // "1" sends one file's chunks to every connection at once in parallel mode:
  // files run one at a time, each using the whole pool.
  llm_split_file: "0",
  active_connection_id: "",
  scan_exclude_folders: "",
  scan_profiles: "[]",
  translate_without_video: "off",
  embedded_subtitles: "1",
  embedded_scan_extract: "0",
  embedded_languages: "",
  embedded_srt_copy: "0",
  context_window: "5",
  parallel_chunks: "1",
  request_timeout_s: "300",
  // Refinement Pass (Pass 2): optional second LLM editing call per chunk for
  // natural flow/tone. Default off. Never degrades below pass-1 — a refined
  // chunk is only accepted when it returns the exact same line count.
  refine_pass: "0",
  // Series-Wide Memory (§2): when "1", a .subsmelt_glossary.json file in each
  // translated file's folder is loaded before analysis and updated after, so a
  // series stays consistent across files. Default off — behavior unchanged.
  series_memory: "0",
  transcript_cleanup: "0",
  quality_checks: "0",
  review_pass: "off",
  // Subtitle corrections: JSON array of CorrectionRuleSet (src/shared/corrections.ts).
  // Each set fixes recurring terms ("Serenity" → "Sereniti") in the folders it names,
  // in the source subtitle before translation and/or in the translated output.
  correction_rule_sets: "[]",
  auto_scan_interval: "0",
  // Soft monthly token budget for the cost/usage indicator. "0" = unlimited.
  // Display-only: NEVER blocks or throttles translation — it only powers a
  // visible "tokens used vs budget" hint in the UI.
  monthly_token_budget: "0",
  watcher_paused: "0",
  scan_hold_limit: "0",
  transcription_enabled: "0",
  transcription_provider: "whisper",
  whisper_backend_url: "",
  whisper_backend_token: "",
  scribecrate_backend_url: "",
  scribecrate_backend_token: "",
  scribecrate_beam_size: "",
  scribecrate_temperature: "0",
  scribecrate_initial_prompt: "",
  scribecrate_word_timestamps: "0",
  lemonade_backend_url: "",
  lemonade_backend_token: "",
  lemonade_model: LEMONADE_DEFAULT_MODEL,
  // The active connection, projected from the two named pairs for existing callers.
  transcription_backend_url: "",
  transcription_backend_token: "",
  transcription_model: "small",
  transcription_device: "cpu",
  transcription_language: "auto",
  transcription_sort_by: "date",
  transcription_sort_dir: "desc",
  transcription_missing_subtitle_behavior: "ask",
  // "1" packs the audio locally before the upload; "0" sends the media as it
  // is. Media above the upload limit is packed either way.
  transcription_audio_only_upload: "1",
  // "1" when Whisper and the translation model share one GPU: translation then
  // runs in batches after pending transcriptions (gpu-gate.ts).
  gpu_shared: "0",
  // "1" when, on that shared GPU, Convert-page translations also take turns
  // with Whisper instead of running beside it (gpu-gate.ts).
  convert_gpu_shared: "0",
  youtube_download_dir: "YouTube",
  prompt: `You are a professional subtitle translator.
You will receive subtitle text in an automatically detected source language.
Translate all subtitles into {{lang}}.
Note: {{additional}}
Do not merge sentences, translate them individually.
Return the translated subtitles in the same order and length as the input.
1. Detect the input subtitle language
2. Translate the input subtitles into {{lang}}
3. Convert names into {{lang}}
4. Return only the translated text, no explanations`,
};

// Settings fixed in 1.0 at the value every install used. A config holding
// another value runs with the fixed one, and the startup log says so.
const FIXED_SETTINGS: Readonly<Record<string, string>> = {
  scan_mode: "recursive",
  preferred_chinese: "zh-TW",
  transcription_compute_type: "int8",
  transcription_output_format: "srt",
  transcription_max_line_length: "42",
  transcription_max_subtitle_duration: "6",
  transcription_use_vad: "1",
  transcription_max_concurrent: "1",
  transcription_low_ram_behavior: "ask",
  transcription_request_timeout_s: "1800",
  youtube_notes_dir: "/notes",
};

function warnAboutFixedSettings(saved: Record<string, string>): void {
  const changed = Object.entries(FIXED_SETTINGS).filter(([key, value]) => key in saved && saved[key] !== value);
  if (changed.length > 0)
    logger.warn(
      "system",
      `These settings are fixed now, and their saved values are ignored: ${changed.map(([key, value]) => `${key} ${saved[key]} → ${value}`).join(", ")}`,
    );
}

// Saved settings with no default: one the server records, and old folder rules
// that folder-settings.ts moves out at startup.
const SETTINGS_WITHOUT_DEFAULT: ReadonlySet<string> = new Set(["media_scanned", ...RETIRED_FOLDER_RULE_KEYS]);

/**
 * The saved settings this version reads. A setting a release removed is
 * dropped here, so it is neither used nor shown, and leaves config.json at the
 * next save.
 */
function knownSettings(settings: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(settings).filter(([key]) => key in DEFAULT_SETTINGS || SETTINGS_WITHOUT_DEFAULT.has(key)),
  );
}

const DEFAULT_TASK: TranslationTask = {
  id: 1,
  source_lang: AUTO_SOURCE_LANGUAGE,
  target_lang: "English",
  output_pattern: "{{name}}.{{lang_code}}.srt",
  lang_code: "eng",
  enabled: 1,
  prompt_override: "",
  created_at: new Date().toISOString(),
};

// --- Load / Save ---

function defaultConfig(): ConfigData {
  return { settings: { ...DEFAULT_SETTINGS } };
}

/** A config from before saved connections keeps its LLM setup: its single-connection keys become connections. */
function withSingleConnectionMigrated(settings: Record<string, string>): Record<string, string> {
  if (settings.llm_connections) return settings;
  const connections = connectionsFromSingleConnectionSettings(settings);
  if (!connections) return settings;
  logger.info("system", `Moved the single-connection LLM settings into ${connections.length} saved connection(s)`);
  const selected = connections.find((c) => c.id === settings.cloud_provider);
  return {
    ...settings,
    llm_connections: JSON.stringify(connections),
    ...(selected && !settings.active_connection_id ? { active_connection_id: selected.id } : {}),
  };
}

// Environment variables that set connections or the transcription backend before 1.0. Settings are the only source now.
const RETIRED_ENV_VARIABLES = [
  "LLM_ENDPOINT",
  "API_KEY",
  "API_KEY_FILE",
  "MODEL",
  "WHISPER_BACKEND_URL",
  "WHISPER_BACKEND_TOKEN",
  "WHISPER_BACKEND_TOKEN_FILE",
  "WHISPER_TRANSPORT",
  "WHISPER_AUDIO_ONLY_UPLOAD",
];

function warnAboutRetiredEnvVariables(): void {
  const set = RETIRED_ENV_VARIABLES.filter((name) => process.env[name] !== undefined);
  if (set.length > 0)
    logger.warn(
      "system",
      `${set.join(", ")} no longer configure SubSmelt and are ignored; set these in Settings instead`,
    );
}

const LEGACY_PLAYLISTS_SETTING = "youtube_playlists";

/** Tasks config.json held before they moved to the database, brought to this version's rules. */
function upgradedTasks(tasks: TranslationTask[], preferred: PreferredChinese): TranslationTask[] {
  const sourced = tasks.map((task) => ({
    ...task,
    source_lang: !task.source_lang || task.source_lang === "English" ? AUTO_SOURCE_LANGUAGE : task.source_lang,
  }));
  // Tasks from before the language-code standard move to it ("en" -> "eng").
  // One at a time, so two old spellings of one language never both take its code.
  return standardizeTasks(sourced, preferred);
}

// The task and playlist lists config.json still holds, read at load; null once they live in the database.
let legacyLists: LegacyLists | null = null;

function loadConfig(): ConfigData {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, "utf8");
      const data = JSON.parse(raw) as Partial<ConfigData>;
      const input = withSingleConnectionMigrated(data.settings ?? {});
      const saved = namedSpeechSettings(input, input.transcription_provider);
      // Merge defaults for any missing settings
      const settings = knownSettings({ ...DEFAULT_SETTINGS, ...saved });
      const retired = Object.keys(saved).filter((key) => !(key in settings) && key !== LEGACY_PLAYLISTS_SETTING);
      warnAboutFixedSettings(saved);
      legacyLists = legacyListsOf(data);
      if (legacyLists?.tasks) legacyLists.tasks = upgradedTasks(legacyLists.tasks, preferredChinese());
      if (retired.length > 0)
        logger.info(
          "system",
          `Ignoring settings that no longer exist (dropped at the next save): ${retired.join(", ")}`,
        );
      return { settings };
    }
  } catch (e) {
    // Keep the operator's tasks, connections and keys recoverable: back the file
    // up, leave it in place, and refuse to overwrite it until the user says so.
    const backup = `${CONFIG_FILE}.broken-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.copyFileSync(CONFIG_FILE, backup);
    // JSON.parse diagnostics can quote the invalid document, including its keys.
    const message = e instanceof SyntaxError ? "Invalid JSON" : errorMessage(e);
    configLoadFailure = { file: CONFIG_FILE, backup, message };
    logger.error(
      "system",
      `Could not read ${CONFIG_FILE} (${message}). Copied it to ${backup}; running on defaults and not saving until the file is fixed or replaced from Settings.`,
    );
    return defaultConfig();
  }

  // First run: the defaults are saved once the task tables are set up, so a
  // crash before then still shows the next start that there was no config.json.
  configMissing = true;
  return defaultConfig();
}

let configMissing = false;

export interface ConfigLoadFailure {
  file: string;
  backup: string;
  message: string;
}

// Set when config.json exists but could not be parsed. Until the user replaces
// it from Settings, nothing writes the file: the first background save (a scan
// recording media_scanned) would otherwise swap their setup for the defaults.
let configLoadFailure: ConfigLoadFailure | null = null;
let skippedSaveLogged = false;

function saveConfig(config: ConfigData): void {
  if (configLoadFailure) {
    if (!skippedSaveLogged) {
      skippedSaveLogged = true;
      logger.warn("system", `Not saving settings: ${configLoadFailure.file} could not be read and is kept as it is.`);
    }
    return;
  }
  writeConfig(config);
}

function writePrivateFile(file: string, json: string): void {
  // The mode passed to open only applies to new files. Secure an existing file before writing keys to it.
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.ftruncateSync(fd);
    fs.writeFileSync(fd, json, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function readSavedConfig(): string | null {
  try {
    return fs.readFileSync(CONFIG_FILE, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Names sort in time order, so a backup made in the same millisecond as another takes the next one. */
function backupName(time: number): string {
  return `config-${new Date(time).toISOString().replace(/[-:.]/g, "")}.json`;
}

function keepBackup(previous: string): void {
  fs.mkdirSync(CONFIG_BACKUP_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(CONFIG_BACKUP_DIR, 0o700);
  const taken = new Set(fs.readdirSync(CONFIG_BACKUP_DIR));
  let time = Date.now();
  while (taken.has(backupName(time))) time++;
  writePrivateFile(path.join(CONFIG_BACKUP_DIR, backupName(time)), previous);
}

function pruneBackups(): void {
  const backups = fs
    .readdirSync(CONFIG_BACKUP_DIR)
    .filter((name) => /^config-\d{8}T\d{9}Z\.json$/.test(name))
    .sort();
  for (const name of backups.slice(0, -CONFIG_BACKUP_COUNT)) fs.rmSync(path.join(CONFIG_BACKUP_DIR, name));
}

function writeConfig(config: ConfigData): void {
  const tmpPath = `${CONFIG_FILE}.tmp`;
  const json = JSON.stringify({ settings: storedSpeechSettings(config.settings) }, null, 2);
  const previous = readSavedConfig();
  if (previous === json) return;
  writePrivateFile(tmpPath, json);
  if (previous !== null) keepBackup(previous);
  try {
    fs.renameSync(tmpPath, CONFIG_FILE);
  } catch {
    writePrivateFile(CONFIG_FILE, json);
    try {
      fs.unlinkSync(tmpPath);
    } catch (e) {
      console.error(`[Config] Failed to remove temp file ${tmpPath}:`, e);
    }
  }
  if (previous !== null) pruneBackups();
}

// In-memory cache — loaded once, written on every mutation
const _config: ConfigData = loadConfig();
warnAboutRetiredEnvVariables();

function logListTablesReport(report: ListTablesReport): void {
  if (legacyLists)
    logger.info(
      "system",
      `Moved ${report.tasks} translation task(s), ${report.playlists} followed playlist(s), ${report.playlistTasks} playlist task choice(s) and ${report.folderTasks} folder task choice(s) into the database`,
    );
  const { orphans, unreadable, restored } = report;
  if (restored.length > 0)
    logger.warn(
      "system",
      `Restored ${restored.length} translation task(s) the database names but config.json did not describe${report.taskListMissing ? " (it had no task list)" : ""}: ${restored.map((task) => task.target_lang).join(", ")}. Their jobs, folder batches and folder choices are kept, but they translate nothing until you give each its language under Languages${report.heldJobs > 0 ? `; their ${report.heldJobs} waiting job(s) are set to error until then` : ""}.`,
    );
  for (const task of report.skippedTasks)
    logger.warn(
      "system",
      `config.json lists task id ${task.id} (${task.target_lang}), but the database already has a task with that id, added while config.json could not be read. Kept the database's; config.json's is in the copy taken before the upgrade`,
    );
  for (const playlist of report.skippedPlaylists)
    logger.warn(
      "system",
      `config.json follows playlist ${playlist.id} (${playlist.title}), but the database already follows it, saved while config.json could not be read. Kept the database's; config.json's is in the copy taken before the upgrade`,
    );
  const dropped = [
    [orphans.jobs, "job(s)"],
    [orphans.batches, "folder batch(es)"],
    [orphans.playlistTasks, "playlist task choice(s)"],
    [orphans.folderTasks, "folder task choice(s)"],
    [orphans.folders, "folder setting(s) left with no choice"],
  ].filter(([count]) => count !== 0);
  if (dropped.length > 0)
    logger.info(
      "system",
      `Removed ${dropped.map(([count, what]) => `${count} ${what}`).join(", ")} that named translation tasks config.json no longer lists, deleted before this version`,
    );
  for (const id of new Set(report.duplicateTaskIds))
    logger.warn(
      "system",
      `config.json listed task id ${id} more than once. Kept the first; the others are in the copy of config.json taken before the upgrade`,
    );
  if (unreadable.tasks + unreadable.playlists > 0)
    logger.warn(
      "system",
      `Left out ${unreadable.tasks} task(s) and ${unreadable.playlists} playlist(s) config.json held but that could not be read; they are in the copy of config.json taken before the upgrade`,
    );
}

/** Runs an upgrade step; one the data folder has no room for stops the start, in the log too. */
function withRoomToUpgrade<T>(work: () => T): T {
  try {
    return withinDiskSpace(db, work);
  } catch (error) {
    if (error instanceof NotEnoughDiskSpace) logger.error("system", error.message);
    throw error;
  }
}

function rollbackPoint(): void {
  const point = keepRollbackPoint(db, CONFIG_FILE);
  if (!point) return;
  logger.info("system", `${savedCopies(point)} before changing them`);
}

/** What a rollback point saved, as the log says it. */
function savedCopies(point: RollbackPoint): string {
  if (point.config === null)
    return `config.json did not exist before this upgrade, so there is no copy of it. Saved the database as ${point.database}`;
  if (!point.configWritten)
    return `Kept the copy of config.json already at ${point.config} as it was. Saved the database as ${point.database}`;
  return `Saved config.json as ${point.config} and the database as ${point.database}`;
}

/**
 * Moves the task and playlist lists into the database, once. A start with
 * something to move first copies config.json and the database, as they are
 * now, for going back.
 */
function migrateListsIfPending(): void {
  if (listTablesApplied(db)) return;
  const report = withRoomToUpgrade(() => {
    if (legacyLists || !hasForeignKey(db, "jobs", "task_id", "tasks")) {
      checkRoomToUpgrade(db);
      rollbackPoint();
    }
    return applyListTables(db, legacyLists, { ...DEFAULT_TASK });
  });
  if (!report) return;
  logListTablesReport(report);
  const compacted = compactAfterUpgrade(db);
  if (compacted) logger.info("system", compacted);
}

/**
 * Takes the lists out of config.json once the database holds them. Each run
 * reads where the last one stopped: the database commits the lists and its
 * marker at once, and config.json loses them only after, so a crash at any
 * point leaves a state the next start finishes.
 */
function dropListsFromConfig(): void {
  if (!legacyLists) return;
  if (!configMatchesNewestCopy(db, CONFIG_FILE)) {
    // Not this upgrade's lists: an older version wrote them after it, say after going back to 1.0.0.
    const point = withRoomToUpgrade(() => {
      checkRoomToUpgrade(db);
      return takeRollbackPoint(db, CONFIG_FILE);
    });
    logger.warn(
      "system",
      `config.json held task and playlist lists again, as a version before this one writes them. The database keeps its own lists and these were left out of config.json. ${savedCopies(point)}.`,
    );
  }
  writeConfig(_config);
  legacyLists = null;
}

if (!configLoadFailure) {
  migrateListsIfPending();
  dropListsFromConfig();
  if (configMissing) saveConfig(_config);
}
// Also while config.json cannot be read: a task added then must not take an id old jobs name.
if (!listTablesApplied(db)) reserveTaskIds(db, null);

export function getConfigLoadFailure(): ConfigLoadFailure | null {
  return configLoadFailure;
}

/** The user chose to replace the unreadable file with the settings running now. */
export function replaceBrokenConfig(): void {
  // The rollback copy keeps the unreadable file: it is what config.json held before the upgrade.
  migrateListsIfPending();
  writeConfig(_config);
  configLoadFailure = null;
  skippedSaveLogged = false;
}

// --- Settings ---

export function getSetting(key: string): string {
  if (key === "transcription_backend_url") key = speechConnection(getSetting("transcription_provider")).server;
  if (key === "transcription_backend_token") key = speechConnection(getSetting("transcription_provider")).secret;
  return _config.settings[key] ?? DEFAULT_SETTINGS[key] ?? "";
}

/** The value a setting ships with, before config.json changes it. */
export function defaultSetting(key: string): string {
  return DEFAULT_SETTINGS[key] ?? "";
}

export function removeSettings(keys: readonly string[]): void {
  if (!keys.some((key) => key in _config.settings)) return;
  const settings = Object.fromEntries(Object.entries(_config.settings).filter(([key]) => !keys.includes(key)));
  saveConfig({ ..._config, settings });
  _config.settings = settings;
}

export function setSetting(key: string, value: string): void {
  setSettings({ [key]: value });
}

// Save the whole patch before exposing it to readers so a failed write is safe to retry.
export function setSettings(patch: Record<string, string>): void {
  const provider = patch.transcription_provider || getSetting("transcription_provider");
  const settings = { ..._config.settings, ...namedSpeechSettings(patch, provider) };
  saveConfig({ ..._config, settings });
  _config.settings = settings;
}

// Allow-list of writable setting keys for POST /api/settings. Derived from the
// known schema (DEFAULT_SETTINGS) so it stays in sync automatically — any key
// the UI legitimately persists has a default here. Requests carrying unknown
// keys are rejected (skipped) by the route to avoid arbitrary config injection.
const WRITABLE_SETTING_KEYS: ReadonlySet<string> = new Set(Object.keys(DEFAULT_SETTINGS));

export function isWritableSettingKey(key: string): boolean {
  return WRITABLE_SETTING_KEYS.has(key);
}

export function getAllSettings(): Record<string, string> {
  const merged = { ...DEFAULT_SETTINGS, ..._config.settings };
  merged.transcription_backend_url = getSetting("transcription_backend_url");
  merged.transcription_backend_token = getSetting("transcription_backend_token");
  // A blank saved list still shows the client and the queue a connection to set up.
  if (typeof merged.llm_connections !== "string" || !merged.llm_connections.trim()) {
    merged.llm_connections = DEFAULT_SETTINGS.llm_connections;
  }
  return merged;
}

// --- Translation Tasks ---

/** The Chinese script written as .chi: Traditional (Taiwan). Simplified is written as .chs. */
export function preferredChinese(): PreferredChinese {
  return "zh-TW";
}

interface TaskRow extends Omit<TranslationTask, "former_lang_codes" | "restored"> {
  former_lang_codes: string;
  restored: number;
}

function taskFromRow({ former_lang_codes, restored, ...row }: TaskRow): TranslationTask {
  const former = JSON.parse(former_lang_codes) as string[];
  return {
    ...row,
    ...(former.length > 0 ? { former_lang_codes: former } : {}),
    ...(restored === 1 ? { restored: 1 as const } : {}),
  };
}

/** Why a task the upgrade restored without its language cannot translate yet. */
export function restoredTaskError(task: Pick<TranslationTask, "id" | "target_lang">): string {
  return `Task #${task.id} (${task.target_lang}) was restored by the upgrade without its language. Edit it under Languages to give it one first.`;
}

const selectTasks = db.prepare("SELECT * FROM tasks ORDER BY id");
const selectTask = db.prepare("SELECT * FROM tasks WHERE id = ?");
const selectTaskWithCode = db.prepare("SELECT 1 FROM tasks WHERE lang_code = ? AND id IS NOT ?");
const insertTask = db.prepare(
  "INSERT INTO tasks (source_lang, target_lang, output_pattern, lang_code, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)",
);
const writeTask = db.prepare(`
  UPDATE tasks SET source_lang = @source_lang, target_lang = @target_lang, output_pattern = @output_pattern,
    lang_code = @lang_code, former_lang_codes = @former_lang_codes, enabled = @enabled, prompt_override = @prompt_override,
    restored = @restored
  WHERE id = @id
`);
const removeTask = db.prepare("DELETE FROM tasks WHERE id = ?");
const selectRunningJob = db.prepare("SELECT 1 FROM jobs WHERE task_id = ? AND status = 'translating'");

function saveTask(task: TranslationTask): void {
  writeTask.run({
    ...task,
    former_lang_codes: JSON.stringify(task.former_lang_codes ?? []),
    restored: task.restored ?? 0,
  });
}

export function getTasks(): TranslationTask[] {
  return (selectTasks.all() as TaskRow[]).map(taskFromRow);
}

export function getTask(id: number): TranslationTask | undefined {
  const row = selectTask.get(id) as TaskRow | undefined;
  return row && taskFromRow(row);
}

// The lang_code lands in output file names ("Movie.<lang_code>.srt") and in
// prompt context, so it must be a plain token — a traversal or separator would
// compose paths outside the media folder.
const LANG_CODE_RE = /^[A-Za-z0-9_-]+$/;

export function validateTaskLangCode(langCode: string, excludeTaskId?: number): string | null {
  if (!LANG_CODE_RE.test(langCode)) return "lang_code must contain only letters, digits, dashes and underscores";
  if (selectTaskWithCode.get(langCode, excludeTaskId ?? null))
    return `A task with language code "${langCode}" already exists — two tasks sharing it would write the same output files`;
  return null;
}

/**
 * Why a task cannot be added now, or null. Until the list move runs,
 * config.json holds the tasks: while it cannot be read, a new task could take
 * an id one of them has, and the follows and folders naming that id would
 * then use it once the file is fixed.
 */
export function taskCreationRefusal(): string | null {
  if (!configLoadFailure || listTablesApplied(db)) return null;
  return "config.json could not be read. Fix config.json first; SubSmelt keeps your old tasks there.";
}

export function createTask(task: {
  source_lang: string;
  target_lang: string;
  output_pattern: string;
  lang_code: string;
  enabled?: 0 | 1;
}): { lastInsertRowid: number } {
  const refusal = taskCreationRefusal();
  if (refusal) throw new Error(refusal);
  const { lastInsertRowid } = insertTask.run(
    task.source_lang,
    task.target_lang,
    task.output_pattern,
    standardTaskLangCode(task, preferredChinese()),
    task.enabled ?? 1,
    new Date().toISOString(),
  );
  return { lastInsertRowid: Number(lastInsertRowid) };
}

export type TaskUpdate =
  | { kind: "missing" }
  | { kind: "running" }
  | { kind: "updated"; dropped: number; movedFrom: string[] };

/** The language a task's files are in, and the code their names carry for it. */
function languageOf(task: Pick<TranslationTask, "target_lang" | "lang_code">): string {
  return `${taskTargetLanguage(task, preferredChinese())}\0${standardTaskLangCode(task, preferredChinese())}`;
}

/**
 * Saves the edit. A task moved to another language leaves the old one's
 * files alone: its jobs are moved to the new names (see
 * moveTaskJobsToNewLanguage), so nothing it writes later lands in a file
 * named for the old language. A job translating now refuses that move.
 */
export const updateTask = db.transaction(
  (
    id: number,
    updates: Partial<{
      source_lang: string;
      target_lang: string;
      output_pattern: string;
      lang_code: string;
      enabled: number;
      prompt_override: string;
    }>,
  ): TaskUpdate => {
    const stored = getTask(id);
    if (!stored) return { kind: "missing" };
    const defined = Object.fromEntries(Object.entries(updates).filter(([, value]) => value !== undefined));
    const task: TranslationTask = { ...stored, ...defined };
    const newLanguage = languageOf(task) !== languageOf(stored);
    if (newLanguage && selectRunningJob.get(id)) return { kind: "running" };
    // A restored task's name only says it was restored: naming its language is what makes it translate.
    if (task.target_lang !== stored.target_lang) delete task.restored;
    const previousLanguage = standardTaskLangCode(stored, preferredChinese());
    const next = standardTaskLangCode(task, preferredChinese());
    // A code another task already has stays as it is, as loading leaves it.
    if (!selectTaskWithCode.get(next, id)) task.lang_code = next;
    if (next !== previousLanguage) {
      // Another language now: files named with the old one's codes are not this task's.
      task.former_lang_codes = [];
    } else if (task.lang_code !== stored.lang_code) {
      // The same language, spelled the standard way: files written with the old code keep counting.
      task.former_lang_codes = [...new Set([...(stored.former_lang_codes ?? []), stored.lang_code])];
    }
    saveTask(task);
    if (!newLanguage) return { kind: "updated", dropped: 0, movedFrom: [] };
    const moved = moveTaskJobsToNewLanguage(id, (job) =>
      path.join(path.dirname(job.srt_path), taskOutputName(job.srt_path, task)),
    );
    return { kind: "updated", ...moved };
  },
);

export type TaskDeletion = "deleted" | "missing" | "running";

/**
 * Deletes a task with every job, batch and folder or playlist choice that
 * names it (the foreign keys cascade). A task whose job is translating stays:
 * its worker still holds it.
 */
export const deleteTask = db.transaction((id: number): TaskDeletion => {
  if (selectRunningJob.get(id)) return "running";
  return removeTask.run(id).changes > 0 ? "deleted" : "missing";
});

export function getConfigFilePath(): string {
  return CONFIG_FILE;
}

let lastLoggedSettings: ConfigData["settings"] | undefined;
let logSecrets: string[] = [];
setLogSecretSource(() => {
  const settings = _config.settings;
  if (settings === lastLoggedSettings) return logSecrets;
  lastLoggedSettings = settings;
  logSecrets = [];
  for (const key of SECRET_SETTING_KEYS) {
    const value = settings[key];
    if (typeof value === "string" && value) logSecrets.push(value);
  }
  if (settings.llm_connections) {
    // parseConnections can itself log a warning, so read only the credentials here.
    try {
      const connections: unknown = JSON.parse(settings.llm_connections);
      if (Array.isArray(connections)) {
        for (const connection of connections) {
          if (typeof connection?.apiKey === "string" && connection.apiKey) logSecrets.push(connection.apiKey);
        }
      }
    } catch {}
  }
  return logSecrets;
});
