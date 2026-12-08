import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { hasForeignKey } from "./table-rebuild.js";

/**
 * Copies of config.json and the database taken before the upgrade that moves
 * tasks and playlists into tables, so the user can go back. The first upgrade
 * writes `<file>.pre-tables.bak`; a later one, after going back to an older
 * version, writes `<file>.pre-tables.<time>.bak` beside it, so every rollback
 * point stays. The two copies of one point share a suffix, and a new point
 * takes a suffix neither file has, so a copy the user deleted from one pair
 * never makes another point's copy pass for it.
 */

/**
 * The tables the upgrade rebuilds for their foreign keys, with the key each
 * gets. Each is written twice before the space comes back: to the
 * write-ahead log, and to new pages at the end of the file while the old
 * table still holds its own.
 */
const REBUILT_TABLES = [
  ["jobs", "task_id", "tasks"],
  ["translation_batches", "task_id", "tasks"],
  ["youtube_videos", "playlist_id", "youtube_playlists"],
] as const;
/**
 * Room to spare on top of the estimate, for the logs the upgrade writes and
 * file system blocks. Measured, the estimate alone was 14% to 32% above the
 * real peak: new pages partly reuse free ones.
 */
const UPGRADE_SPACE_MARGIN = 1.1;

const COPY_NAME = /^(.+)\.pre-tables(\.[0-9TZ-]+)?\.bak$/;

export const copyPath = (file: string, suffix: string) => `${file}.pre-tables${suffix}.bak`;

/** The suffixes of `file`'s copies: "" for the first upgrade's, then ".<time>". */
function copySuffixes(file: string): string[] {
  const base = path.basename(file);
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).flatMap((name) => {
    const match = COPY_NAME.exec(name);
    return match && match[1] === base ? [match[2] ?? ""] : [];
  });
}

/** The rollback points either file has a copy for, oldest first. */
function pointSuffixes(dbFile: string, configFile: string): string[] {
  return [...new Set([...copySuffixes(dbFile), ...copySuffixes(configFile)])].sort();
}

function readIfExists(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Writes `file` unless it exists. Returns whether it wrote it. */
function writeOnce(file: string, bytes: Buffer): boolean {
  try {
    fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

function snapshotDatabase(db: Database.Database, file: string): void {
  const dir = path.dirname(file);
  // A copy a crash left half written is never a rollback point.
  for (const name of fs.readdirSync(dir)) if (name.endsWith(".bak.partial")) fs.rmSync(path.join(dir, name));
  const partial = `${file}.partial`;
  db.prepare("VACUUM INTO ?").run(partial);
  fs.chmodSync(partial, 0o600);
  fs.renameSync(partial, file);
}

// What changes when an older version runs: rows added, removed or updated. Logs are left out, since every start writes some.
const FINGERPRINTS: Record<string, string> = {
  jobs: "SELECT COUNT(*), MAX(id), MAX(updated_at) FROM jobs",
  translation_batches: "SELECT COUNT(*), MAX(id), MAX(state) FROM translation_batches",
  folder_settings: "SELECT COUNT(*) FROM folder_settings",
  folder_baseline: "SELECT COUNT(*) FROM folder_baseline",
  youtube_videos: "SELECT COUNT(*), MAX(updated_at) FROM youtube_videos",
  youtube_playlist_items: "SELECT COUNT(*) FROM youtube_playlist_items",
};

function fingerprint(db: Database.Database): string {
  return JSON.stringify(
    Object.entries(FINGERPRINTS).map(([table, sql]) => {
      try {
        return db.prepare(sql).raw().get();
      } catch {
        return table;
      }
    }),
  );
}

function matchesCopy(db: Database.Database, configFile: string, config: Buffer | null, suffix: string): boolean {
  const configCopy = readIfExists(copyPath(configFile, suffix));
  if (configCopy === null ? config !== null : config === null || !configCopy.equals(config)) return false;
  if (!fs.existsSync(copyPath(db.name, suffix))) return false;
  const copy = new Database(copyPath(db.name, suffix), { readonly: true, fileMustExist: true });
  try {
    return fingerprint(copy) === fingerprint(db);
  } finally {
    copy.close();
  }
}

/** Whether config.json holds what the newest rollback copy of it holds. */
export function configMatchesNewestCopy(db: Database.Database, configFile: string): boolean {
  const newest = pointSuffixes(db.name, configFile).at(-1);
  if (newest === undefined) return false;
  const copy = readIfExists(copyPath(configFile, newest));
  const config = readIfExists(configFile);
  return copy !== null && config !== null && copy.equals(config);
}

export interface RollbackPoint {
  /** null when there was no config.json to copy. */
  config: string | null;
  /** False when a copy already stood at `config` and was left as it was. */
  configWritten: boolean;
  database: string;
}

/** Copies config.json and the database as they are now, as a new rollback point. */
export function takeRollbackPoint(db: Database.Database, configFile: string): RollbackPoint {
  const config = readIfExists(configFile);
  const suffix =
    pointSuffixes(db.name, configFile).length === 0 ? "" : `.${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const configCopy = config === null ? null : copyPath(configFile, suffix);
  const configWritten = configCopy !== null && config !== null && writeOnce(configCopy, config);
  const database = copyPath(db.name, suffix);
  snapshotDatabase(db, database);
  return { config: configCopy, configWritten, database };
}

/**
 * Takes a rollback point unless the newest one already holds this state, as
 * it does when an earlier start stopped before the migration committed.
 * Returns the copies written, or null when none were needed.
 */
export function keepRollbackPoint(db: Database.Database, configFile: string): RollbackPoint | null {
  const newest = pointSuffixes(db.name, configFile).at(-1);
  if (newest !== undefined && matchesCopy(db, configFile, readIfExists(configFile), newest)) return null;
  return takeRollbackPoint(db, configFile);
}

const megabytes = (bytes: number) => `${Math.ceil(bytes / 1024 / 1024)} MB`;

function freeDiskSpace(dir: string): number {
  const stats = fs.statfsSync(dir);
  return stats.bavail * stats.bsize;
}

/** The upgrade stopped, with nothing changed, because the data folder has no room for it. */
export class NotEnoughDiskSpace extends Error {
  constructor(db: Database.Database) {
    const dir = path.dirname(db.name);
    super(
      `Not enough free disk space in ${dir} to upgrade the database: it needs about ${megabytes(spaceNeeded(db))} free (a copy of the database, and room to rewrite its jobs twice) and ${megabytes(freeDiskSpace(dir))} is free. Nothing was changed. Free some space and start SubSmelt again.`,
    );
  }
}

const tablesToRebuild = (db: Database.Database) =>
  REBUILT_TABLES.filter(([table, column, parent]) => !hasForeignKey(db, table, column, parent)).map(([table]) => table);

/** What the upgrade writes at its peak: the rollback copy, then each rebuilt table twice. */
function spaceNeeded(db: Database.Database): number {
  const files = [db.name, `${db.name}-wal`].reduce(
    (sum, file) => sum + (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0),
    0,
  );
  const rebuilt = db
    .prepare(
      `SELECT IFNULL(SUM(pgsize), 0) FROM dbstat
       WHERE aggregate = TRUE AND name IN (SELECT name FROM sqlite_master WHERE tbl_name IN (SELECT value FROM json_each(?)))`,
    )
    .pluck()
    .get(JSON.stringify(tablesToRebuild(db))) as number;
  return Math.ceil((files + 2 * rebuilt) * UPGRADE_SPACE_MARGIN);
}

/** Refuses, before anything is written, an upgrade the data folder has no room for. */
export function checkRoomToUpgrade(db: Database.Database): void {
  if (freeDiskSpace(path.dirname(db.name)) < spaceNeeded(db)) throw new NotEnoughDiskSpace(db);
}

/**
 * Runs an upgrade step, turning a disk that fills up during it into the same
 * refusal as the check before it. A full disk leaves the step's transaction
 * rolled back, and a half-written copy is removed by the next start.
 */
export function withinDiskSpace<T>(db: Database.Database, work: () => T): T {
  try {
    return work();
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "SQLITE_FULL" || code === "ENOSPC") throw new NotEnoughDiskSpace(db);
    throw error;
  }
}

/**
 * The rebuilt tables leave their old pages free inside the file, which would
 * otherwise keep its upgraded size. VACUUM writes the database out again, so
 * it runs only when twice its live size is free. Returns what happened, for the log.
 */
export function compactAfterUpgrade(db: Database.Database): string | null {
  // The write-ahead log keeps the size of everything the upgrade rewrote until it is truncated.
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
  } catch (error) {
    return `Could not shrink the write-ahead log after the upgrade (${(error as Error).message}); SQLite reuses its space`;
  }
  const pageSize = db.pragma("page_size", { simple: true }) as number;
  const freePages = db.pragma("freelist_count", { simple: true }) as number;
  if (freePages === 0) return null;
  const live = ((db.pragma("page_count", { simple: true }) as number) - freePages) * pageSize;
  if (freeDiskSpace(path.dirname(db.name)) < live * 2)
    return `Left ${megabytes(freePages * pageSize)} of free pages in the database, which SQLite reuses: not enough disk space to compact it`;
  const started = Date.now();
  try {
    db.exec("VACUUM");
    db.pragma("wal_checkpoint(TRUNCATE)");
  } catch (error) {
    return `Could not compact the database (${(error as Error).message}); its ${megabytes(freePages * pageSize)} of free pages are reused by SQLite`;
  }
  return `Compacted the database to ${megabytes(live)} in ${Date.now() - started} ms`;
}
