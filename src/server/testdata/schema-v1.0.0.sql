-- The database schema SubSmelt 1.0.0 creates on an empty data folder (db.ts, usage.ts, youtube/store.ts).
CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    srt_path TEXT NOT NULL,
    output_path TEXT NOT NULL,
    video_path TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    priority INTEGER NOT NULL DEFAULT 0,
    force INTEGER NOT NULL DEFAULT 0,
    total_cues INTEGER DEFAULT 0,
    completed_cues INTEGER DEFAULT 0,
    error TEXT,
    analysis_context TEXT,
    duration_seconds REAL,
    started_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')), analysis_work_key TEXT, used_connections TEXT, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, output_claim TEXT, batch_id INTEGER REFERENCES translation_batches(id) ON DELETE SET NULL, source_track INTEGER, kept_source_lines INTEGER, untranslated_lines INTEGER,
    UNIQUE(srt_path, task_id)
  );
CREATE UNIQUE INDEX idx_jobs_output_claim ON jobs (output_claim) WHERE output_claim IS NOT NULL;
CREATE TABLE translation_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    folder TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('folder', 'subfolders')),
    task_id INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'paused', 'cancelled', 'done')),
    total INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );
CREATE INDEX idx_jobs_batch ON jobs (batch_id, status) WHERE batch_id IS NOT NULL;
CREATE INDEX idx_jobs_pending_priority ON jobs (status, priority DESC, created_at ASC, id ASC);
CREATE INDEX idx_jobs_list_order ON jobs (priority DESC, created_at DESC, id DESC);
CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    level TEXT NOT NULL,
    category TEXT NOT NULL,
    message TEXT NOT NULL,
    job_id INTEGER,
    meta TEXT
  );
CREATE INDEX idx_logs_job_id ON logs (job_id, id);
CREATE INDEX idx_logs_level ON logs (level, id);
CREATE TABLE folder_settings (
    path TEXT PRIMARY KEY,
    automation TEXT NOT NULL CHECK (automation IN ('inherit', 'new_only', 'manual')),
    new_only_since TEXT,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('inherit', 'any', 'language')),
    source_language TEXT,
    other_languages INTEGER NOT NULL DEFAULT 0,
    no_subtitle TEXT NOT NULL CHECK (no_subtitle IN ('inherit', 'ask', 'transcribe', 'transcribe_and_translate')),
    extra_task_ids TEXT NOT NULL DEFAULT '[]',
    without_video TEXT NOT NULL CHECK (without_video IN ('inherit', 'on', 'off')),
    CHECK ((automation = 'new_only') = (new_only_since IS NOT NULL)),
    CHECK ((source_kind = 'language') = (source_language IS NOT NULL))
  );
CREATE TABLE folder_baseline (
    folder TEXT NOT NULL REFERENCES folder_settings (path) ON DELETE CASCADE,
    path_key TEXT NOT NULL,
    PRIMARY KEY (folder, path_key)
  ) WITHOUT ROWID
;
CREATE TABLE seen_top_folders (name TEXT PRIMARY KEY, seen_at TEXT NOT NULL);
CREATE TABLE llm_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    job_id INTEGER,
    src TEXT NOT NULL,
    srt_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    connection_label TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL
  );
CREATE INDEX idx_llm_usage_ts ON llm_usage (ts);
CREATE INDEX idx_llm_usage_model ON llm_usage (provider, model);
CREATE TABLE youtube_videos (
    video_id      TEXT PRIMARY KEY,
    playlist_id   TEXT NOT NULL,
    title         TEXT NOT NULL,
    channel       TEXT,
    duration_s    INTEGER,
    published_at  TEXT,
    added_at      TEXT,
    status        TEXT NOT NULL,
    skip_kind     TEXT,
    reason        TEXT,
    attempts      INTEGER NOT NULL DEFAULT 0,
    retry_after   TEXT,
    media_path    TEXT,
    subtitle_path TEXT,
    note_path     TEXT,
    user_queued_at TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  , subtitle_plan TEXT, transcript_source TEXT, content_kind TEXT);
CREATE INDEX idx_youtube_videos_playlist ON youtube_videos (playlist_id, status);
CREATE INDEX idx_youtube_videos_saved_notes ON youtube_videos (video_id) WHERE note_path IS NOT NULL;
CREATE TABLE youtube_playlist_items (
    playlist_id   TEXT NOT NULL,
    video_id      TEXT NOT NULL REFERENCES youtube_videos(video_id),
    position      INTEGER,
    first_seen_at TEXT NOT NULL,
    removed_at    TEXT,
    PRIMARY KEY (playlist_id, video_id)
  );
CREATE TABLE youtube_exact_dates (
    video_id    TEXT PRIMARY KEY,
    upload_date TEXT NOT NULL
  );
CREATE TABLE youtube_date_lookups (
    video_id  TEXT PRIMARY KEY,
    misses    INTEGER NOT NULL,
    tried_at  TEXT NOT NULL,
    retry_at  TEXT NOT NULL
  );
CREATE TABLE youtube_media_dates (
    video_id  TEXT PRIMARY KEY,
    mtime_ms  INTEGER NOT NULL
  );
CREATE TABLE youtube_sync_state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
CREATE TABLE youtube_note_changes (
    seq                INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id           TEXT NOT NULL,
    kind               TEXT NOT NULL,
    playlist_id        TEXT NOT NULL,
    note_path          TEXT,
    previous_note_path TEXT,
    title              TEXT NOT NULL,
    reason             TEXT,
    at                 TEXT NOT NULL
  );
CREATE INDEX idx_youtube_note_changes_video ON youtube_note_changes (video_id, seq);
