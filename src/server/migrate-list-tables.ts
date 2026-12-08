import type Database from "better-sqlite3";
import type { TranslationTask } from "../shared/tasks.js";
import { jobsTableSql, translationBatchesTableSql } from "./db.js";
import { hasForeignKey, rebuildTable, transactionCheckingForeignKeys } from "./table-rebuild.js";
import { insertPlaylistRow, parseStoredPlaylists, type YoutubePlaylist } from "./youtube/playlists.js";

/**
 * Moves the translation tasks and followed playlists out of config.json into
 * tables, and gives every row that names one a foreign key to it. The tables
 * and the marker commit in one transaction, so a crash leaves either nothing
 * or everything; config.json keeps its lists until then, and the caller drops
 * them only after. upgrade-rollback.ts copies both files first.
 */

export const LIST_TABLES_MIGRATION = "list-tables";

/** What config.json held before tasks and playlists became tables. */
export interface LegacyLists {
  tasks: TranslationTask[] | null;
  nextTaskId: number | null;
  playlists: string | null;
  /** Task entries too broken to read. They stay only in the backup. */
  unreadableTasks: number;
  /** The ids of those entries, where one could be read: their rows are not leftovers of deleted tasks. */
  unreadableTaskIds: number[];
  /** Ids listed more than once. The first entry with the id is kept, the others stay only in the backup. */
  duplicateTaskIds: number[];
}

export interface ListTablesReport {
  tasks: number;
  playlists: number;
  playlistTasks: number;
  folderTasks: number;
  /** Entries config.json held that could not be read, kept only in the backup. */
  unreadable: { tasks: number; playlists: number };
  /** Rows that named a task deleted before this version, which a delete now removes with it. */
  orphans: { jobs: number; batches: number; playlistTasks: number; folderTasks: number; folders: number };
  /** True when config.json had no task list to read, so no row counted as a deleted task's. */
  taskListMissing: boolean;
  /** Tasks rows named that config.json could not describe, added back disabled and marked `restored`. */
  restored: TranslationTask[];
  /** Waiting jobs of the restored tasks, set to error until their task is edited. */
  heldJobs: number;
  duplicateTaskIds: number[];
  /** Listed tasks whose id the database already gave a task, added while config.json could not be read. */
  skippedTasks: TranslationTask[];
  /** Listed follows of a playlist the database already follows, saved while config.json could not be read. */
  skippedPlaylists: YoutubePlaylist[];
}

export function listTablesApplied(db: Database.Database): boolean {
  return db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(LIST_TABLES_MIGRATION) !== undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A task id as config.json or a folder choice holds it: 5, or "5" from a hand edit. */
function taskIdOf(value: unknown): number | null {
  const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(id) && (id as number) > 0 ? (id as number) : null;
}

function readTask(entry: unknown): TranslationTask | null {
  const id = isObject(entry) ? taskIdOf(entry.id) : null;
  if (!isObject(entry) || id === null) return null;
  if (typeof entry.target_lang !== "string" || typeof entry.lang_code !== "string") return null;
  const former = Array.isArray(entry.former_lang_codes)
    ? entry.former_lang_codes.filter((code): code is string => typeof code === "string")
    : [];
  return {
    id,
    source_lang: typeof entry.source_lang === "string" ? entry.source_lang : "",
    target_lang: entry.target_lang,
    output_pattern: typeof entry.output_pattern === "string" ? entry.output_pattern : "",
    lang_code: entry.lang_code,
    ...(former.length > 0 ? { former_lang_codes: former } : {}),
    enabled: entry.enabled === 0 || entry.enabled === false ? 0 : 1,
    prompt_override: typeof entry.prompt_override === "string" ? entry.prompt_override : "",
    created_at: typeof entry.created_at === "string" ? entry.created_at : new Date().toISOString(),
  };
}

/** The lists a parsed config.json holds, or null when it holds none of them. */
export function legacyListsOf(raw: unknown): LegacyLists | null {
  if (!isObject(raw)) return null;
  const settings = isObject(raw.settings) ? raw.settings : {};
  const hasTasks = Array.isArray(raw.tasks);
  const hasPlaylists = "youtube_playlists" in settings;
  if (!hasTasks && !("_next_task_id" in raw) && !hasPlaylists) return null;
  const entries: unknown[] = Array.isArray(raw.tasks) ? raw.tasks : [];
  const tasks: TranslationTask[] = [];
  const unreadableTaskIds: number[] = [];
  const duplicateTaskIds: number[] = [];
  for (const entry of entries) {
    const task = readTask(entry);
    const id = task?.id ?? (isObject(entry) ? taskIdOf(entry.id) : null);
    if (id !== null && (tasks.some((kept) => kept.id === id) || unreadableTaskIds.includes(id)))
      duplicateTaskIds.push(id);
    else if (task) tasks.push(task);
    else if (id !== null) unreadableTaskIds.push(id);
  }
  return {
    tasks: hasTasks ? tasks : null,
    nextTaskId: Number.isSafeInteger(raw._next_task_id) ? (raw._next_task_id as number) : null,
    playlists: hasPlaylists && typeof settings.youtube_playlists === "string" ? settings.youtube_playlists : null,
    unreadableTasks: entries.length - tasks.length - duplicateTaskIds.length,
    unreadableTaskIds,
    duplicateTaskIds,
  };
}

/** Adds the tasks, never over a row already there. Returns the ones whose id was taken. */
function insertTasks(db: Database.Database, tasks: readonly TranslationTask[]): TranslationTask[] {
  const insert = db.prepare(`
    INSERT INTO tasks (id, source_lang, target_lang, output_pattern, lang_code, former_lang_codes, enabled, restored, prompt_override, created_at)
    VALUES (@id, @source_lang, @target_lang, @output_pattern, @lang_code, @former_lang_codes, @enabled, @restored, @prompt_override, @created_at)
    ON CONFLICT (id) DO NOTHING
  `);
  return tasks.filter(
    (task) =>
      insert.run({
        ...task,
        former_lang_codes: JSON.stringify(task.former_lang_codes ?? []),
        restored: task.restored ?? 0,
      }).changes === 0,
  );
}

const taskExists = (db: Database.Database) => {
  const select = db.prepare("SELECT 1 FROM tasks WHERE id = ?");
  return (id: number) => select.get(id) !== undefined;
};

/** Adds the follows, never over one the database already holds. */
function insertPlaylists(
  db: Database.Database,
  raw: string | null,
): { playlists: number; links: number; orphans: number; unreadable: number; skipped: YoutubePlaylist[] } {
  const playlists = parseStoredPlaylists(raw ?? "[]");
  let stored: unknown;
  try {
    stored = JSON.parse(raw || "[]");
  } catch {
    stored = [];
  }
  const exists = taskExists(db);
  const followed = db.prepare("SELECT 1 FROM youtube_playlists WHERE id = ? AND follow IS NOT NULL");
  const skipped = playlists.filter((playlist) => followed.get(playlist.id) !== undefined);
  let links = 0;
  let orphans = 0;
  for (const [position, playlist] of playlists.entries()) {
    if (skipped.includes(playlist)) continue;
    const kept = playlist.subtitleTaskIds.filter(exists);
    insertPlaylistRow(db, { ...playlist, subtitleTaskIds: kept }, position);
    links += kept.length;
    orphans += playlist.subtitleTaskIds.length - kept.length;
  }
  const unreadable = Array.isArray(stored) ? stored.length - playlists.length : 0;
  return { playlists: playlists.length - skipped.length, links, orphans, unreadable, skipped };
}

const hasFolderTaskColumn = (db: Database.Database) =>
  (db.prepare("PRAGMA table_info(folder_settings)").all() as Array<{ name: string }>).some(
    (column) => column.name === "extra_task_ids",
  );

/** Each folder's task choices, as the extra_task_ids JSON list held them. */
function folderTaskChoices(db: Database.Database): Map<string, number[]> {
  const choices = new Map<string, number[]>();
  if (!hasFolderTaskColumn(db)) return choices;
  const rows = db.prepare("SELECT path, extra_task_ids FROM folder_settings").all() as Array<{
    path: string;
    extra_task_ids: string;
  }>;
  for (const row of rows) {
    let ids: unknown;
    try {
      ids = JSON.parse(row.extra_task_ids);
    } catch {
      ids = [];
    }
    choices.set(
      row.path,
      [...new Set(Array.isArray(ids) ? ids.map(taskIdOf) : [])].filter((id) => id !== null),
    );
  }
  return choices;
}

/**
 * folder_settings.extra_task_ids (a JSON list) becomes rows of folder_tasks.
 * A folder whose every choice named a deleted task, and that inherits the
 * rest, loses its record, as deleting the task would have removed it.
 */
function moveFolderTasks(db: Database.Database): { links: number; orphans: number; folders: number } {
  if (!hasFolderTaskColumn(db)) return { links: 0, orphans: 0, folders: 0 };
  const exists = taskExists(db);
  const insert = db.prepare("INSERT OR IGNORE INTO folder_tasks (folder, task_id) VALUES (?, ?)");
  const emptied: string[] = [];
  let links = 0;
  let orphans = 0;
  for (const [folder, ids] of folderTaskChoices(db)) {
    const kept = ids.filter(exists);
    for (const id of kept) links += insert.run(folder, id).changes;
    orphans += ids.length - kept.length;
    if (ids.length > 0 && kept.length === 0) emptied.push(folder);
  }
  db.exec("ALTER TABLE folder_settings DROP COLUMN extra_task_ids");
  const dropBaseline = db.prepare("DELETE FROM folder_baseline WHERE folder = ?");
  const dropInheriting = db.prepare(`
    DELETE FROM folder_settings WHERE path = ? AND automation = 'inherit' AND source_kind = 'inherit'
      AND no_subtitle = 'inherit' AND without_video = 'inherit'`);
  let folders = 0;
  for (const folder of emptied) {
    const removed = dropInheriting.run(folder).changes;
    if (removed > 0) dropBaseline.run(folder);
    folders += removed;
  }
  return { links, orphans, folders };
}

/**
 * Keeps a new task off every id config.json's counter or a row has named, so
 * it never takes over the jobs of a deleted or unreadable task. Safe to run
 * at every start.
 */
export function reserveTaskIds(db: Database.Database, nextTaskId: number | null): void {
  const used = Math.max(0, (nextTaskId ?? 1) - 1, ...referencedTaskIds(db));
  db.prepare(
    "INSERT INTO sqlite_sequence (name, seq) SELECT 'tasks', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'tasks')",
  ).run();
  db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'tasks'").run(used);
}

/** Every task id a job, a folder batch or a folder choice names. */
function referencedTaskIds(db: Database.Database): number[] {
  const rows = db
    .prepare("SELECT task_id FROM jobs UNION SELECT task_id FROM translation_batches")
    .pluck()
    .all() as number[];
  const folders = [...folderTaskChoices(db).values()].flat();
  return [...new Set([...rows, ...folders])].filter((id) => Number.isSafeInteger(id)).sort((a, b) => a - b);
}

/**
 * A disabled placeholder for each id rows name but config.json could not
 * describe. Nothing tells its language for sure, so it translates nothing
 * until an edit names one, and its waiting jobs wait as errors till then.
 */
function restoreTasks(ids: readonly number[], template: TranslationTask): TranslationTask[] {
  const created_at = new Date().toISOString();
  return ids.map((id) => ({
    ...template,
    id,
    target_lang: `Restored task ${id}`,
    lang_code: `task${id}`,
    enabled: 0,
    restored: 1 as const,
    prompt_override: "",
    created_at,
  }));
}

function holdJobsOf(db: Database.Database, tasks: readonly TranslationTask[]): number {
  if (tasks.length === 0) return 0;
  return db
    .prepare(
      `UPDATE jobs SET status = 'error', updated_at = datetime('now'),
         error = 'Its translation task was restored without its language. Edit the task under Languages, then retry.'
       WHERE status IN ('pending', 'translating') AND task_id IN (SELECT value FROM json_each(?))`,
    )
    .run(JSON.stringify(tasks.map((task) => task.id))).changes;
}

const KEEP_KNOWN_TASKS = "task_id IN (SELECT id FROM tasks)";
const TASK_CHILDREN = ["jobs", "translation_batches", "youtube_playlist_tasks", "folder_tasks"];

/**
 * Applies the migration once. `legacy` is what config.json holds. With no
 * task list there (no config.json, or an unreadable one replaced), no row is
 * a deleted task's: each task id rows name comes back (see restoreTasks), and
 * a first start with nothing named gets `defaultTask`. A task already in the
 * table, added while config.json could not be read, stays as it is. Returns
 * null when an earlier start already applied it.
 */
export function applyListTables(
  db: Database.Database,
  legacy: LegacyLists | null,
  defaultTask: TranslationTask,
): ListTablesReport | null {
  return transactionCheckingForeignKeys(db, TASK_CHILDREN, () => {
    if (listTablesApplied(db)) return null;
    const taskListMissing = !legacy?.tasks;
    const listed = legacy?.tasks ?? [];
    const exists = taskExists(db);
    const unknown = referencedTaskIds(db).filter(
      (id) =>
        !listed.some((task) => task.id === id) &&
        !exists(id) &&
        (taskListMissing || legacy?.unreadableTaskIds.includes(id)),
    );
    const empty = db.prepare("SELECT COUNT(*) FROM tasks").pluck().get() === 0;
    const tasks = taskListMissing && unknown.length === 0 && empty ? [defaultTask] : listed;
    const restored = restoreTasks(unknown, defaultTask);
    const skippedTasks = insertTasks(db, [...tasks, ...restored]);
    reserveTaskIds(db, legacy?.nextTaskId ?? null);
    const playlists = insertPlaylists(db, legacy?.playlists ?? null);
    const folders = moveFolderTasks(db);
    const batches = hasForeignKey(db, "translation_batches", "task_id", "tasks")
      ? 0
      : rebuildTable(db, "translation_batches", translationBatchesTableSql, KEEP_KNOWN_TASKS);
    const jobs = hasForeignKey(db, "jobs", "task_id", "tasks")
      ? 0
      : rebuildTable(db, "jobs", jobsTableSql, KEEP_KNOWN_TASKS);
    const heldJobs = holdJobsOf(db, restored);
    db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(
      LIST_TABLES_MIGRATION,
      new Date().toISOString(),
    );
    return {
      tasks: tasks.length - skippedTasks.length,
      playlists: playlists.playlists,
      playlistTasks: playlists.links,
      folderTasks: folders.links,
      unreadable: { tasks: legacy?.unreadableTasks ?? 0, playlists: playlists.unreadable },
      orphans: {
        jobs,
        batches,
        playlistTasks: playlists.orphans,
        folderTasks: folders.orphans,
        folders: folders.folders,
      },
      taskListMissing,
      restored,
      heldJobs,
      duplicateTaskIds: legacy?.duplicateTaskIds ?? [],
      skippedTasks,
      skippedPlaylists: playlists.skipped,
    };
  });
}
