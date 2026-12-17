import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import Database from "better-sqlite3";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-review-columns-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Opens the database as this version does, in its own process, so db.ts migrates it on import. */
function openWithThisVersion(data: string): void {
  execFileSync(
    process.execPath,
    ["--import", "tsx", "-e", "const { default: db } = await import('./src/server/db.ts'); db.close();"],
    { env: { ...process.env, DATA_DIR: data, CONFIG_DIR: path.join(root, "config") }, stdio: "pipe" },
  );
}

function seeded(name: string, sql: string): string {
  const data = path.join(root, name);
  fs.mkdirSync(data, { recursive: true });
  const db = new Database(path.join(data, "subsmelt.db"));
  db.exec(sql);
  db.close();
  return data;
}

const columns = (data: string, table: string) => {
  const db = new Database(path.join(data, "subsmelt.db"), { readonly: true });
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name);
  } finally {
    db.close();
  }
};

const OLD_JOBS = `CREATE TABLE jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, srt_path TEXT NOT NULL, output_path TEXT NOT NULL,
  video_path TEXT, status TEXT NOT NULL DEFAULT 'pending', priority INTEGER NOT NULL DEFAULT 0, force INTEGER NOT NULL DEFAULT 0,
  total_cues INTEGER DEFAULT 0, completed_cues INTEGER DEFAULT 0, error TEXT, analysis_context TEXT, duration_seconds REAL,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')), UNIQUE(srt_path, task_id));
  INSERT INTO jobs (task_id, srt_path, output_path, status) VALUES (1, '/media/Serenity.srt', '/media/Serenity.fra.srt', 'done');`;

test("a 1.0.1 database gains the review columns, and its finished job asks for no review", () => {
  const data = seeded("v101", OLD_JOBS);

  openWithThisVersion(data);

  assert.ok(columns(data, "jobs").includes("requested_review"));
  assert.ok(columns(data, "job_review_flags").includes("dismissed"));
  const db = new Database(path.join(data, "subsmelt.db"), { readonly: true });
  assert.deepEqual(db.prepare("SELECT status, requested_review FROM jobs").get(), {
    status: "done",
    requested_review: null,
  });
  db.close();
});

test("a database whose review flags predate Dismiss keeps every flag, none of them dismissed", () => {
  const data = seeded(
    "flags",
    `${OLD_JOBS}
    ALTER TABLE jobs ADD COLUMN review_pass TEXT;
    CREATE TABLE job_review_flags (
      job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE, cue_index INTEGER NOT NULL,
      issue TEXT NOT NULL, note TEXT NOT NULL, suggestion TEXT, translation TEXT NOT NULL,
      applied INTEGER NOT NULL DEFAULT 0 CHECK (applied IN (0, 1)), PRIMARY KEY (job_id, cue_index)
    ) WITHOUT ROWID;
    INSERT INTO job_review_flags VALUES (1, 2, 'meaning', 'Says Anchor.', 'Cap sur Anchor.', 'Cap sur Serenity.', 0);`,
  );

  openWithThisVersion(data);
  openWithThisVersion(data);

  const db = new Database(path.join(data, "subsmelt.db"), { readonly: true });
  assert.deepEqual(db.prepare("SELECT cue_index, applied, dismissed FROM job_review_flags").all(), [
    { cue_index: 2, applied: 0, dismissed: 0 },
  ]);
  db.close();
});
