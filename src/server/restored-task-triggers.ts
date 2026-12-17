import Database from "better-sqlite3";

// A task the upgrade restored without its language has nothing to translate
// into, so no job of it waits or runs: an insert is refused (createJob reports
// it) and a move back to the queue leaves the row as it is.
export const RESTORED_TASK_TRIGGERS_SQL = `
  CREATE TRIGGER IF NOT EXISTS jobs_restored_task_insert BEFORE INSERT ON jobs
  WHEN NEW.status IN ('pending', 'translating') AND (SELECT restored FROM tasks WHERE id = NEW.task_id) = 1
  BEGIN SELECT RAISE(ABORT, 'restored task'); END;
  CREATE TRIGGER IF NOT EXISTS jobs_restored_task_update BEFORE UPDATE OF status ON jobs
  WHEN NEW.status IN ('pending', 'translating') AND (SELECT restored FROM tasks WHERE id = NEW.task_id) = 1
  BEGIN SELECT RAISE(IGNORE); END;
`;

/** The schema rows SQLite stores for these triggers, by name, as a backup may hold them. */
export function restoredTaskTriggerSchema(): Map<string, string> {
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE tasks (id INTEGER PRIMARY KEY, restored INTEGER); CREATE TABLE jobs (task_id INTEGER, status TEXT);",
    );
    db.exec(RESTORED_TASK_TRIGGERS_SQL);
    const rows = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'").all() as Array<{
      name: string;
      sql: string;
    }>;
    return new Map(rows.map((row) => [row.name, row.sql]));
  } finally {
    db.close();
  }
}
