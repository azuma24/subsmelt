import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import Database from "better-sqlite3";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-quality-columns-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Opens the database as this version does, in its own process, so db.ts migrates it on import. */
function openWithThisVersion(data: string): void {
  execFileSync(
    process.execPath,
    ["--import", "tsx", "-e", "const { default: db } = await import('./src/server/db.ts'); db.close();"],
    { env: { ...process.env, DATA_DIR: data, CONFIG_DIR: path.join(root, "config") }, stdio: "pipe" },
  );
}

// The jobs table as 1.0.1 left it, with one finished translation.
const V101_JOBS = `CREATE TABLE jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, srt_path TEXT NOT NULL, output_path TEXT NOT NULL,
  video_path TEXT, status TEXT NOT NULL DEFAULT 'pending', priority INTEGER NOT NULL DEFAULT 0, force INTEGER NOT NULL DEFAULT 0,
  total_cues INTEGER DEFAULT 0, completed_cues INTEGER DEFAULT 0, error TEXT, analysis_context TEXT, duration_seconds REAL,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')), review_pass TEXT,
  UNIQUE(srt_path, task_id));
  INSERT INTO jobs (task_id, srt_path, output_path, status, updated_at)
  VALUES (1, '/media/Serenity.srt', '/media/Serenity.fra.srt', 'done', '2026-12-01 10:00:00');`;

test("a 1.0.1 database gains the quality count columns, uncounted, and opening it twice changes nothing more", () => {
  const data = path.join(root, "v101");
  fs.mkdirSync(data, { recursive: true });
  const seed = new Database(path.join(data, "subsmelt.db"));
  seed.exec(V101_JOBS);
  seed.close();

  openWithThisVersion(data);
  openWithThisVersion(data);

  const db = new Database(path.join(data, "subsmelt.db"), { readonly: true });
  try {
    assert.deepEqual(
      db.prepare("SELECT status, quality_flagged, quality_fixable, source_digest, updated_at FROM jobs").all(),
      [
        {
          status: "done",
          quality_flagged: null,
          quality_fixable: null,
          source_digest: null,
          updated_at: "2026-12-01 10:00:00",
        },
      ],
    );
  } finally {
    db.close();
  }
});
