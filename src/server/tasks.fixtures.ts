import type Database from "better-sqlite3";

/** Gives each id a task row, so the jobs and batches a test makes may name it. */
export function addTaskRows(db: Database.Database, ...ids: number[]): void {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO tasks (id, source_lang, target_lang, output_pattern, lang_code, created_at) VALUES (?, 'Automatic', ?, '{{name}}.{{lang_code}}.srt', ?, '2026-01-01T00:00:00.000Z')",
  );
  for (const id of ids) insert.run(id, `Language ${id}`, `l${id}`);
}
