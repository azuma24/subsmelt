import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

// Each "start" is a new process that loads config.ts and the YouTube store, as the server does at boot.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-list-tables-"));
const moduleUrl = (file: string) => JSON.stringify(pathToFileURL(path.resolve("src/server", file)).href);
const probe = path.join(scratch, "start.mts");
fs.writeFileSync(
  probe,
  `const db = (await import(${moduleUrl("db.ts")})).default;
   if (process.env.CRASH_AT_COMMIT) {
     db.function("crash_now", () => process.kill(process.pid, "SIGKILL"));
     db.exec("CREATE TRIGGER IF NOT EXISTS crash_at_commit AFTER INSERT ON schema_migrations BEGIN SELECT crash_now(); END");
   }
   if (process.env.EXTRA_PAGES) db.pragma("max_page_count = " + (db.pragma("page_count", { simple: true }) + Number(process.env.EXTRA_PAGES)));
   const config = await import(${moduleUrl("config.ts")});
   const { YoutubeStore } = await import(${moduleUrl("youtube/store.ts")});
   const { readPlaylists, savePlaylist } = await import(${moduleUrl("youtube/playlists.ts")});
   const { listFolderSettings } = await import(${moduleUrl("folder-settings.ts")});
   new YoutubeStore(db);
   let refused = null;
   if (process.env.ADD_TASK) {
     try {
       config.createTask(JSON.parse(process.env.ADD_TASK));
     } catch (error) {
       refused = error.message;
     }
   }
   if (process.env.ADD_FOLLOW) savePlaylist(JSON.parse(process.env.ADD_FOLLOW));
   if (process.env.REPLACE_BROKEN) config.replaceBrokenConfig();
   console.log(JSON.stringify({
     refused,
     tasks: config.getTasks(),
     playlists: readPlaylists(),
     folders: listFolderSettings().map((f) => [f.path, f.extraTaskIds]),
   }));`,
);

const PLAYLIST_A = "PLaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PLAYLIST_B = "PLbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const UNFOLLOWED = "PLgonegonegonegonegonegonegonegone";

/** A config.json as 1.0.0 writes it: three tasks with gaps from deleted ones, and two follows. */
const LEGACY_TASKS = [
  {
    id: 2,
    source_lang: "Automatic",
    target_lang: "English",
    output_pattern: "{{name}}.{{lang_code}}.srt",
    lang_code: "eng",
    enabled: 0,
    prompt_override: "",
    created_at: "2026-04-12T03:43:49.407Z",
  },
  {
    id: 5,
    source_lang: "Automatic",
    target_lang: "Traditional Chinese (Taiwan)",
    output_pattern: "{{name}}.{{lang_code}}.srt",
    lang_code: "chi",
    enabled: 1,
    prompt_override: "",
    created_at: "2026-10-04T02:27:27.743Z",
    former_lang_codes: ["zh-TW"],
  },
  {
    id: 6,
    source_lang: "Automatic",
    target_lang: "Indonesian",
    output_pattern: "Subs/{{name}}.{{lang_code}}.srt",
    lang_code: "ind",
    enabled: 0,
    prompt_override: "Keep it formal.",
    created_at: "2026-12-02T14:01:53.378Z",
  },
];
const LEGACY_PLAYLISTS = [
  {
    id: PLAYLIST_A,
    title: "Talks",
    folder: "Talks",
    enabled: true,
    mode: "auto",
    backfill: { kind: "posted_since", date: "2026-09-01" },
    media: { type: "audio", format: "m4a" },
    captions: "prefer_youtube",
    subtitleTaskIds: [5, 2],
    checkEveryMinutes: 60,
    include: { shorts: false, live: false },
    secondBrainExport: true,
  },
  {
    id: PLAYLIST_B,
    title: "Lessons",
    folder: "Lessons/2026",
    enabled: false,
    mode: "manual",
    backfill: { kind: "added_since", date: "2026-08-15" },
    media: { type: "video", maxHeight: 720, codec: "h264", container: "mp4" },
    captions: "whisper_only",
    subtitleTaskIds: [6, 3],
    checkEveryMinutes: 120,
    include: { shorts: true, live: false },
    secondBrainExport: false,
  },
  { id: "not a playlist", title: "Broken" },
];
const LEGACY_CONFIG = JSON.stringify(
  {
    settings: {
      llm_connections: JSON.stringify([
        { id: "local", label: "Local", provider: "local", apiKey: "", model: "m", endpoint: "http://127.0.0.1:9/v1" },
      ]),
      scan_folders: "Shows,Talks",
      transcription_backend_token: "whisper-token",
      youtube_playlists: JSON.stringify(LEGACY_PLAYLISTS),
      youtube_download_dir: "YouTube Playlist Downloads",
      media_scanned: "1",
    },
    tasks: LEGACY_TASKS,
    _next_task_id: 7,
  },
  null,
  2,
);

/** The rows a 1.0.0 database holds: jobs of live and deleted tasks, a batch, folder choices and videos. */
function seedDatabase(file: string, schema: string): void {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec(fs.readFileSync(path.join("src/server/testdata", schema), "utf8"));
  db.prepare(
    "INSERT INTO translation_batches (id, folder, scope, task_id, state, total, created_at) VALUES (?, ?, ?, ?, ?, ?, '2026-11-20 10:00:00')",
  ).run(1, "Shows", "subfolders", 5, "paused", 2);
  db.prepare(
    "INSERT INTO translation_batches (id, folder, scope, task_id, state, total, created_at) VALUES (?, ?, ?, ?, ?, ?, '2026-11-20 10:00:00')",
  ).run(2, "Old", "folder", 4, "done", 1);
  const job = db.prepare(`
    INSERT INTO jobs (id, task_id, srt_path, output_path, status, batch_id, total_cues, completed_cues, input_tokens, output_claim, analysis_context, created_at, updated_at)
    VALUES (@id, @task, @srt, @out, @status, @batch, 10, @done, 1234, @claim, @context, '2026-11-20 10:00:00', '2026-11-21 10:00:00')`);
  const jobs = [
    { id: 1, task: 2, srt: "/media/Shows/E01.srt", status: "done", batch: null, done: 10 },
    { id: 2, task: 5, srt: "/media/Shows/E01.srt", status: "done", batch: 1, done: 10 },
    { id: 3, task: 5, srt: "/media/Shows/E02.srt", status: "pending", batch: 1, done: 0 },
    { id: 4, task: 6, srt: "/media/Talks/a.srt", status: "error", batch: null, done: 4 },
    { id: 5, task: 3, srt: "/media/Old/x.srt", status: "done", batch: null, done: 10 },
    { id: 7, task: 4, srt: "/media/Old/y.srt", status: "pending", batch: 2, done: 0 },
  ];
  for (const j of jobs) {
    const out = j.srt.replace(/\.srt$/, `.t${j.task}.srt`);
    job.run({ ...j, out, claim: j.status === "done" ? out.toLowerCase() : null, context: `context of job ${j.id}` });
  }
  // Jobs 8 and 9 were created and cleared later: the counter stays at 9.
  db.prepare("UPDATE sqlite_sequence SET seq = 9 WHERE name = 'jobs'").run();
  db.prepare(
    // Dated now: a start deletes logs older than 30 days.
    "INSERT INTO logs (timestamp, level, category, message, job_id) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'info', 'queue', 'x', 2)",
  ).run();
  const folder = db.prepare(`
    INSERT INTO folder_settings (path, automation, source_kind, no_subtitle, extra_task_ids, without_video)
    VALUES (?, 'inherit', 'inherit', 'inherit', ?, ?)`);
  folder.run("Shows", "[5]", "inherit");
  folder.run("Talks", "[6,2,6]", "on");
  folder.run("Old", "[3]", "off");
  const video = db.prepare(`
    INSERT INTO youtube_videos (video_id, playlist_id, title, status, note_path, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z')`);
  video.run("aaaaaaaaaa1", PLAYLIST_A, "First talk", "done", "Talks/First talk.md");
  video.run("aaaaaaaaaa2", PLAYLIST_A, "Second talk", "queued", null);
  video.run("ggggggggggg", UNFOLLOWED, "Kept after unfollow", "done", "Gone/Kept.md");
  const item = db.prepare(
    "INSERT INTO youtube_playlist_items (playlist_id, video_id, position, first_seen_at) VALUES (?, ?, ?, '2026-11-01T00:00:00Z')",
  );
  item.run(PLAYLIST_A, "aaaaaaaaaa1", 1);
  item.run(PLAYLIST_A, "aaaaaaaaaa2", 2);
  item.run(UNFOLLOWED, "ggggggggggg", 1);
  db.close();
}

interface Install {
  root: string;
  configFile: string;
  dbFile: string;
}

function legacyInstall(name: string, schema = "schema-v1.0.0.sql"): Install {
  const root = path.join(scratch, name);
  const install = {
    root,
    configFile: path.join(root, "config", "config.json"),
    dbFile: path.join(root, "data", "subsmelt.db"),
  };
  fs.mkdirSync(path.dirname(install.configFile), { recursive: true });
  fs.mkdirSync(path.dirname(install.dbFile), { recursive: true });
  fs.mkdirSync(path.join(root, "media"));
  fs.writeFileSync(install.configFile, LEGACY_CONFIG, { mode: 0o600 });
  seedDatabase(install.dbFile, schema);
  return install;
}

function start(install: Install, env: Record<string, string> = {}, preload: string[] = []) {
  return spawnSync(process.execPath, ["--import", "tsx", ...preload.flatMap((file) => ["--import", file]), probe], {
    env: {
      ...process.env,
      CONFIG_DIR: path.dirname(install.configFile),
      DATA_DIR: path.dirname(install.dbFile),
      MEDIA_DIR: path.join(install.root, "media"),
      ...env,
    },
    encoding: "utf8",
  });
}

function startOk(install: Install, env: Record<string, string> = {}) {
  const child = start(install, env);
  assert.equal(child.status, 0, child.stderr);
  return { ...JSON.parse(child.stdout.trim().split("\n").pop() as string), log: `${child.stdout}${child.stderr}` };
}

type Row = Record<string, unknown>;

/** Every row the migration touches, in a stable order. */
function dump(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    const all = (sql: string) => db.prepare(sql).all() as Row[];
    const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table) !== undefined;
    return {
      tasks: has("tasks") ? all("SELECT * FROM tasks ORDER BY id") : [],
      playlists: has("youtube_playlists") ? all("SELECT * FROM youtube_playlists ORDER BY id") : [],
      playlistTasks: has("youtube_playlist_tasks") ? all("SELECT * FROM youtube_playlist_tasks ORDER BY 1, 2") : [],
      folderTasks: has("folder_tasks") ? all("SELECT * FROM folder_tasks ORDER BY 1, 2") : [],
      jobs: all("SELECT * FROM jobs ORDER BY id"),
      batches: all("SELECT * FROM translation_batches ORDER BY id"),
      videos: all("SELECT * FROM youtube_videos ORDER BY video_id"),
      items: all("SELECT * FROM youtube_playlist_items ORDER BY 1, 2"),
      folders: all("SELECT path, automation, without_video FROM folder_settings ORDER BY path"),
      logs: all("SELECT job_id, message FROM logs WHERE category = 'queue'"),
      sequence: all("SELECT * FROM sqlite_sequence WHERE name IN ('jobs', 'tasks') ORDER BY name"),
      migrations: has("schema_migrations") ? all("SELECT name FROM schema_migrations") : [],
      keys: Object.fromEntries(
        ["jobs", "translation_batches", "youtube_videos"].map((t) => [t, all(`PRAGMA foreign_key_list(${t})`)]),
      ),
    };
  } finally {
    db.close();
  }
}

const savedConfig = (install: Install) => JSON.parse(fs.readFileSync(install.configFile, "utf8"));
const configFiles = (install: Install) => fs.readdirSync(path.dirname(install.configFile)).sort();
const pick = (rows: Row[], keys: string[]) => rows.map((row) => Object.fromEntries(keys.map((key) => [key, row[key]])));
const withoutColumnsAddedAtStart = (rows: Row[], before: Row[]) => pick(rows, Object.keys(before[0]));

for (const schema of ["schema-v0.9.17.sql", "schema-v1.0.0.sql"]) {
  test(`a ${schema.slice(7, -4)} install keeps every task, follow, choice and job it can`, () => {
    const install = legacyInstall(`lossless-${schema}`, schema);
    const before = dump(install.dbFile);

    const seen = startOk(install);
    const after = dump(install.dbFile);

    assert.deepEqual(seen.tasks, LEGACY_TASKS);
    assert.deepEqual(
      seen.playlists.map((p: { id: string; subtitleTaskIds: number[]; backfill: object }) => [
        p.id,
        p.subtitleTaskIds,
        p.backfill,
      ]),
      [
        [PLAYLIST_A, [5, 2], { kind: "posted_since", date: "2026-09-01" }],
        [PLAYLIST_B, [6], { kind: "posted_since", date: "2026-08-15" }],
      ],
    );
    const [talks, lessons] = seen.playlists;
    assert.deepEqual(
      { ...talks, subtitleTaskIds: undefined },
      { ...LEGACY_PLAYLISTS[0], youtubeTitle: "Talks", name: null, subtitleTaskIds: undefined },
    );
    assert.deepEqual(lessons.media, LEGACY_PLAYLISTS[1].media);
    assert.deepEqual(
      [lessons.enabled, lessons.mode, lessons.captions, lessons.checkEveryMinutes, lessons.folder],
      [false, "manual", "whisper_only", 120, "Lessons/2026"],
    );
    assert.deepEqual(
      seen.folders,
      [
        ["Shows", [5]],
        ["Talks", [2, 6]],
        ["Old", []],
      ].sort(),
    );

    // Jobs of tasks 2, 5 and 6 move across unchanged; those of deleted tasks 3 and 4 go with them.
    const kept = (rows: Row[]) => rows.filter((row) => [2, 5, 6].includes(row.task_id as number));
    const jobColumns = Object.keys(before.jobs[0]);
    assert.deepEqual(pick(after.jobs, jobColumns), kept(before.jobs));
    assert.deepEqual(after.batches, kept(before.batches));
    assert.deepEqual(pick(after.videos, ["video_id", "playlist_id", "note_path"]).map(Object.values), [
      ["aaaaaaaaaa1", PLAYLIST_A, "Talks/First talk.md"],
      ["aaaaaaaaaa2", PLAYLIST_A, null],
      ["ggggggggggg", UNFOLLOWED, "Gone/Kept.md"],
    ]);
    assert.deepEqual(
      pick(after.videos, ["video_id", "title", "status", "created_at"]),
      pick(before.videos, ["video_id", "title", "status", "created_at"]),
    );
    assert.deepEqual(after.items, before.items);
    assert.deepEqual(after.logs, before.logs);
    assert.deepEqual(after.sequence, [
      { name: "jobs", seq: 9 },
      { name: "tasks", seq: 6 },
    ]);
    assert.deepEqual(
      after.playlists.map((row) => [row.id, row.follow === null]),
      [
        [PLAYLIST_A, false],
        [PLAYLIST_B, false],
        [UNFOLLOWED, true],
      ],
    );
    for (const table of ["jobs", "translation_batches", "youtube_videos"] as const) {
      assert.ok(after.keys[table].length > before.keys[table].length, `${table} gained a foreign key`);
    }

    const config = savedConfig(install);
    assert.equal("tasks" in config, false);
    assert.equal("_next_task_id" in config, false);
    assert.equal("youtube_playlists" in config.settings, false);
    assert.equal(config.settings.transcription_backend_token, "whisper-token");
    assert.equal(fs.readFileSync(`${install.configFile}.pre-tables.bak`, "utf8"), LEGACY_CONFIG);
    assert.equal(fs.statSync(`${install.configFile}.pre-tables.bak`).mode & 0o777, 0o600);
    assert.deepEqual(pick(dump(`${install.dbFile}.pre-tables.bak`).jobs, jobColumns), before.jobs);
    assert.match(seen.log, /Compacted the database to \d+ MB/);
  });
}

test("a second start changes nothing", () => {
  const install = legacyInstall("twice");
  startOk(install);
  const first = {
    db: dump(install.dbFile),
    config: fs.readFileSync(install.configFile, "utf8"),
    files: configFiles(install),
  };

  startOk(install);

  assert.deepEqual(dump(install.dbFile), first.db);
  assert.equal(fs.readFileSync(install.configFile, "utf8"), first.config);
  assert.deepEqual(configFiles(install), first.files);
});

test("a crash before the move commits leaves both files as they were, and the next start finishes it", () => {
  const clean = legacyInstall("clean");
  startOk(clean);
  const install = legacyInstall("crash");
  const before = dump(install.dbFile);

  const crashed = start(install, { CRASH_AT_COMMIT: "1" });

  assert.equal(crashed.signal, "SIGKILL");
  assert.equal(fs.readFileSync(install.configFile, "utf8"), LEGACY_CONFIG);
  const afterCrash = dump(install.dbFile);
  assert.deepEqual(withoutColumnsAddedAtStart(afterCrash.jobs, before.jobs), before.jobs);
  assert.deepEqual(afterCrash.keys, before.keys);
  assert.deepEqual([afterCrash.tasks, afterCrash.migrations], [[], []]);

  const db = new Database(install.dbFile);
  db.exec("DROP TRIGGER crash_at_commit");
  db.close();
  startOk(install);

  const recovered = dump(install.dbFile);
  const expected = dump(clean.dbFile);
  assert.deepEqual(recovered, expected);
  assert.deepEqual(savedConfig(install), savedConfig(clean));
});

test("a crash after the move commits but before config.json is rewritten only rewrites it", () => {
  const install = legacyInstall("commit-then-crash");
  startOk(install);
  const moved = dump(install.dbFile);
  fs.writeFileSync(install.configFile, LEGACY_CONFIG);

  startOk(install);

  assert.deepEqual(dump(install.dbFile), moved);
  assert.equal("tasks" in savedConfig(install), false);
  assert.deepEqual(
    configFiles(install).filter((name) => name.includes("stale")),
    [],
  );
});

/** The rollback copies written after the first, oldest first: `<file>.pre-tables.<time>.bak`. */
const laterCopies = (file: string) =>
  fs
    .readdirSync(path.dirname(file))
    .filter((name) => /^.+\.pre-tables\.[0-9TZ-]+\.bak$/.test(name) && name.startsWith(path.basename(file)))
    .sort()
    .map((name) => path.join(path.dirname(file), name));

test("lists that come back after the move, as going back to 1.0.0 writes them, get a new rollback point and the tables win", () => {
  const install = legacyInstall("downgraded");
  startOk(install);
  const moved = dump(install.dbFile);
  const firstCopy = fs.readFileSync(`${install.configFile}.pre-tables.bak`, "utf8");
  const downgraded = {
    ...JSON.parse(LEGACY_CONFIG),
    tasks: [{ ...LEGACY_TASKS[0], id: 1, target_lang: "German", lang_code: "ger" }],
    _next_task_id: 2,
  };
  fs.writeFileSync(install.configFile, JSON.stringify(downgraded));

  const seen = startOk(install);

  assert.deepEqual(dump(install.dbFile), moved);
  assert.deepEqual(seen.tasks, LEGACY_TASKS);
  const [configCopy, ...moreConfig] = laterCopies(install.configFile);
  const [dbCopy, ...moreDb] = laterCopies(install.dbFile);
  assert.deepEqual([moreConfig, moreDb], [[], []]);
  assert.deepEqual(JSON.parse(fs.readFileSync(configCopy, "utf8")), downgraded);
  assert.deepEqual(dump(dbCopy).tasks, moved.tasks);
  assert.equal(fs.readFileSync(`${install.configFile}.pre-tables.bak`, "utf8"), firstCopy);
  assert.match(seen.log, /held task and playlist lists again/);
  assert.ok(seen.log.includes(configCopy) && seen.log.includes(dbCopy), "the log names both copies");
  assert.equal("tasks" in savedConfig(install), false);

  startOk(install);
  assert.deepEqual([laterCopies(install.configFile).length, laterCopies(install.dbFile).length], [1, 1]);
});

test("a first start with no config.json gets the one default task, and no copies of an empty install", () => {
  const root = path.join(scratch, "fresh");
  const install = {
    root,
    configFile: path.join(root, "config", "config.json"),
    dbFile: path.join(root, "data", "subsmelt.db"),
  };
  fs.mkdirSync(path.join(root, "media"), { recursive: true });

  const seen = startOk(install);

  assert.deepEqual(
    seen.tasks.map((task: { id: number; target_lang: string; lang_code: string }) => [
      task.id,
      task.target_lang,
      task.lang_code,
    ]),
    [[1, "English", "eng"]],
  );
  assert.deepEqual(seen.playlists, []);
  assert.equal(fs.existsSync(`${install.configFile}.pre-tables.bak`), false);
  assert.equal(fs.existsSync(`${install.dbFile}.pre-tables.bak`), false);
});

const jobsOf = (file: string) => dump(file).jobs.map((job) => [job.id, job.task_id, job.batch_id, job.status] as const);
const taskSummary = (tasks: Array<{ id: number; target_lang: string; lang_code: string; enabled: number }>) =>
  tasks.map((task) => [task.id, task.target_lang, task.lang_code, task.enabled]);
const placeholder = (id: number) => [id, `Restored task ${id}`, `task${id}`, 0];
const RESTORED = [2, 3, 4, 5, 6].map(placeholder);

function assertEverythingRestored(
  install: Install,
  before: ReturnType<typeof dump>,
  seen: { tasks: never; folders: unknown; log: string },
) {
  const after = dump(install.dbFile);
  assert.deepEqual(taskSummary(seen.tasks), RESTORED);
  assert.deepEqual(
    after.jobs.map((job) => job.id),
    before.jobs.map((job) => job.id),
    "every job is kept",
  );
  assert.deepEqual(after.batches, before.batches);
  assert.deepEqual(seen.folders, [
    ["Old", [3]],
    ["Shows", [5]],
    ["Talks", [2, 6]],
  ]);
  // A restored task has no language to translate into yet, so its waiting jobs wait for an edit and a retry.
  assert.deepEqual(
    after.jobs.filter((job) => job.status === "error" && /restored/i.test(String(job.error))).map((job) => job.id),
    [3, 7],
  );
  assert.equal((seen.log.match(/Restored 5 translation task\(s\)/g) ?? []).length, 1, seen.log);
  assert.doesNotMatch(seen.log, /Removed \d+ job/);
}

test("with no config.json, every task the database names comes back as a placeholder, and nothing is removed", () => {
  const install = legacyInstall("no-config");
  fs.rmSync(install.configFile);
  const before = dump(install.dbFile);

  const seen = startOk(install);

  assertEverythingRestored(install, before, seen);
  assert.equal(fs.existsSync(`${install.configFile}.pre-tables.bak`), false);
  assert.match(seen.log, /config\.json did not exist before this upgrade/);
  assert.deepEqual(
    pick(dump(`${install.dbFile}.pre-tables.bak`).jobs, ["id", "task_id"]),
    pick(before.jobs, ["id", "task_id"]),
  );
  assert.equal("tasks" in savedConfig(install), false);
});

test("an unreadable config.json replaced from Settings restores the tasks the database names and keeps the file in the copy", () => {
  const install = legacyInstall("broken-config");
  fs.writeFileSync(install.configFile, "{ not json");
  const before = dump(install.dbFile);

  const seen = startOk(install, { REPLACE_BROKEN: "1" });

  assertEverythingRestored(install, before, seen);
  assert.equal(fs.readFileSync(`${install.configFile}.pre-tables.bak`, "utf8"), "{ not json");
});

test("upgrading again after going back to 1.0.0 keeps a rollback point of what 1.0.0 left", () => {
  const install = legacyInstall("reupgrade");
  startOk(install);
  const firstCopy = fs.readFileSync(`${install.configFile}.pre-tables.bak`, "utf8");
  fs.copyFileSync(`${install.configFile}.pre-tables.bak`, install.configFile);
  fs.copyFileSync(`${install.dbFile}.pre-tables.bak`, install.dbFile);
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(install.dbFile + suffix, { force: true });
  const config = JSON.parse(LEGACY_CONFIG);
  config.tasks.push({ ...LEGACY_TASKS[0], id: 7, target_lang: "German", lang_code: "deu" });
  config._next_task_id = 8;
  fs.writeFileSync(install.configFile, JSON.stringify(config));
  const db = new Database(install.dbFile);
  db.prepare(
    "INSERT INTO jobs (task_id, srt_path, output_path, status) VALUES (7, '/m/new.srt', '/m/new.deu.srt', 'done')",
  ).run();
  db.close();

  const seen = startOk(install);

  assert.deepEqual(
    seen.tasks.map((task: { id: number }) => task.id),
    [2, 5, 6, 7],
  );
  assert.equal(fs.readFileSync(`${install.configFile}.pre-tables.bak`, "utf8"), firstCopy);
  const [configCopy] = laterCopies(install.configFile);
  const [dbCopy] = laterCopies(install.dbFile);
  assert.deepEqual(JSON.parse(fs.readFileSync(configCopy, "utf8")), config);
  assert.equal(dump(dbCopy).jobs.filter((job) => job.task_id === 7).length, 1);
  assert.doesNotMatch(seen.log, /held task and playlist lists again/);

  startOk(install);
  assert.deepEqual([laterCopies(install.configFile).length, laterCopies(install.dbFile).length], [1, 1]);
});

test("a job left in a folder batch of a deleted task loses the batch, not the job", () => {
  const install = legacyInstall("cross-batch");
  const db = new Database(install.dbFile);
  db.prepare("UPDATE jobs SET batch_id = 2 WHERE id = 4").run();
  db.close();

  const seen = startOk(install);

  assert.deepEqual(
    jobsOf(install.dbFile).filter(([id]) => id === 4),
    [[4, 6, null, "error"]],
  );
  assert.match(seen.log, /Cleared batch_id of 1 jobs row\(s\) whose translation_batches row is missing/);
});

test("a numeric string id counts as the id, and a repeated id keeps the first task with a warning", () => {
  const install = legacyInstall("ids");
  const config = JSON.parse(LEGACY_CONFIG);
  config.tasks = [LEGACY_TASKS[0], { ...LEGACY_TASKS[1], id: "5" }, { ...LEGACY_TASKS[2], id: 2 }];
  fs.writeFileSync(install.configFile, JSON.stringify(config));

  const seen = startOk(install);

  assert.deepEqual(
    seen.tasks.map((task: { id: number; lang_code: string }) => [task.id, task.lang_code]),
    [
      [2, "eng"],
      [5, "chi"],
    ],
  );
  assert.deepEqual(
    jobsOf(install.dbFile)
      .filter(([, task]) => task === 5)
      .map(([id]) => id),
    [2, 3],
  );
  assert.match(seen.log, /Moved 2 translation task\(s\)/);
  assert.match(seen.log, /listed task id 2 more than once/);
});

test("a folder whose only choices were deleted tasks loses its record, as deleting a task does", () => {
  const install = legacyInstall("only-deleted");
  const db = new Database(install.dbFile);
  db.prepare(
    "INSERT INTO folder_settings (path, automation, source_kind, no_subtitle, extra_task_ids, without_video) VALUES ('Gone', 'inherit', 'inherit', 'inherit', '[4, 3]', 'inherit')",
  ).run();
  db.close();

  const seen = startOk(install);

  assert.deepEqual(
    seen.folders.map(([folder]: [string]) => folder),
    ["Old", "Shows", "Talks"],
  );
});

test("too little free disk space refuses the upgrade before anything changes", () => {
  const install = legacyInstall("full-disk");
  const before = dump(install.dbFile);
  const fullDisk = path.join(scratch, "full-disk.mts");
  fs.writeFileSync(
    fullDisk,
    `import fs from "node:fs";
     const statfs = fs.statfsSync;
     fs.statfsSync = (...args) => ({ ...statfs(...args), bavail: 1, bfree: 1 });`,
  );

  const child = start(install, {}, [fullDisk]);

  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /Not enough free disk space/);
  assert.equal(fs.readFileSync(install.configFile, "utf8"), LEGACY_CONFIG);
  assert.deepEqual(withoutColumnsAddedAtStart(dump(install.dbFile).jobs, before.jobs), before.jobs);
  assert.deepEqual(dump(install.dbFile).migrations, []);
  assert.equal(fs.existsSync(`${install.dbFile}.pre-tables.bak`), false);
});

test("a task restored from its outputs alone never translates, even when they name a language", () => {
  const install = legacyInstall("named-outputs");
  const config = JSON.parse(LEGACY_CONFIG);
  config.tasks[1] = { id: 5, target_lang: "Spanish" };
  fs.writeFileSync(install.configFile, JSON.stringify(config));
  const db = new Database(install.dbFile);
  db.prepare("UPDATE jobs SET output_path = replace(output_path, '.t5.', '.spa.hi.') WHERE task_id = 5").run();
  db.close();

  const seen = startOk(install);
  const after = dump(install.dbFile);

  assert.deepEqual(taskSummary(seen.tasks), [[2, "English", "eng", 0], placeholder(5), [6, "Indonesian", "ind", 0]]);
  assert.deepEqual(
    after.tasks.filter((task) => task.restored === 1).map((task) => task.id),
    [5],
  );
  assert.deepEqual(
    after.jobs.filter((job) => job.task_id === 5).map((job) => [job.id, job.status]),
    [
      [2, "done"],
      [3, "error"],
    ],
    "the waiting job of the restored task waits for an edit",
  );
});

const FRENCH = {
  source_lang: "Automatic",
  target_lang: "French",
  output_pattern: "{{name}}.{{lang_code}}.srt",
  lang_code: "fra",
};

/** An install whose config.json cannot be read, started once that way. */
function unreadableInstall(name: string, env: Record<string, string> = {}) {
  const install = legacyInstall(name);
  fs.writeFileSync(install.configFile, "{ not json");
  return { install, seen: startOk(install, env) };
}

test("no task is added while config.json is unreadable and still holds the tasks, so fixing it keeps every id", () => {
  const { install, seen } = unreadableInstall("broken-no-new-task", { ADD_TASK: JSON.stringify(FRENCH) });
  assert.match(String(seen.refused), /Fix config\.json first/);
  assert.deepEqual(seen.tasks, []);

  fs.writeFileSync(install.configFile, LEGACY_CONFIG);
  const fixed = startOk(install);

  assert.deepEqual(fixed.tasks, LEGACY_TASKS);
  assert.deepEqual(
    fixed.playlists.map((playlist: { id: string; subtitleTaskIds: number[] }) => [
      playlist.id,
      playlist.subtitleTaskIds,
    ]),
    [
      [PLAYLIST_A, [5, 2]],
      [PLAYLIST_B, [6]],
    ],
  );
});

test("a task can be added again once the unreadable config.json is replaced from Settings", () => {
  const { install } = unreadableInstall("broken-then-replaced");

  const seen = startOk(install, { REPLACE_BROKEN: "1" });
  const added = startOk(install, { ADD_TASK: JSON.stringify(FRENCH) });

  assert.equal(seen.refused, null);
  assert.equal(added.refused, null);
  assert.deepEqual(taskSummary(added.tasks).at(-1), [7, "French", "fra", 1], "a new task takes no id a row names");
});

test("a config.json fixed by hand never overwrites a follow saved while it was unreadable", () => {
  const mine = {
    ...LEGACY_PLAYLISTS[0],
    title: "Talks I follow now",
    youtubeTitle: "Talks I follow now",
    subtitleTaskIds: [],
  };
  const { install } = unreadableInstall("broken-then-fixed", { ADD_FOLLOW: JSON.stringify(mine) });
  fs.writeFileSync(install.configFile, LEGACY_CONFIG);

  const seen = startOk(install);

  const talks = seen.playlists.find((playlist: { id: string }) => playlist.id === PLAYLIST_A);
  assert.equal(talks?.title, "Talks I follow now");
  assert.deepEqual(talks?.subtitleTaskIds, []);
  assert.match(seen.log, new RegExp(`playlist ${PLAYLIST_A} .*Talks.* already follows it`));
});

/** Makes the data folder report `free` times the database (and its WAL) as free space. */
function freeSpacePreload(name: string, free: number): string {
  const file = path.join(scratch, `${name}.mts`);
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
     import path from "node:path";
     const statfs = fs.statfsSync;
     const db = path.join(process.env.DATA_DIR, "subsmelt.db");
     fs.statfsSync = (...args) => {
       const stats = statfs(...args);
       const size = [db, db + "-wal"].reduce((sum, f) => sum + (fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0);
       const blocks = Math.ceil((size * ${free}) / stats.bsize);
       return { ...stats, bavail: blocks, bfree: blocks };
     };`,
  );
  return file;
}

test("free space short of what the upgrade peaks at (the copy, then its jobs written twice) refuses it", () => {
  const install = legacyInstall("tight-disk");
  const db = new Database(install.dbFile);
  db.prepare("UPDATE jobs SET analysis_context = ?").run("x".repeat(300_000));
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
  const before = dump(install.dbFile);

  const child = start(install, {}, [freeSpacePreload("tight-disk", 2.5)]);

  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /Not enough free disk space/);
  assert.deepEqual(dump(install.dbFile).migrations, []);
  assert.deepEqual(withoutColumnsAddedAtStart(dump(install.dbFile).jobs, before.jobs), before.jobs);
});

test("lists that come back after the move need room for their copies only, as no table is rewritten", () => {
  const install = legacyInstall("downgraded-tight-disk");
  const db = new Database(install.dbFile);
  db.prepare("UPDATE jobs SET analysis_context = ?").run("x".repeat(300_000));
  db.close();
  startOk(install);
  fs.writeFileSync(install.configFile, JSON.stringify({ ...JSON.parse(LEGACY_CONFIG), _next_task_id: 8 }));

  const child = start(install, {}, [freeSpacePreload("downgraded-tight-disk", 2.5)]);

  assert.equal(child.status, 0, child.stderr);
  assert.equal("tasks" in savedConfig(install), false);
});

test("a disk that fills during the move stops it with the disk space message, and a later start finishes it", () => {
  const install = legacyInstall("fills-up");
  const before = dump(install.dbFile);

  const child = start(install, { EXTRA_PAGES: "0" });

  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /Not enough free disk space/);
  assert.doesNotMatch(child.stderr, /SqliteError/);
  assert.equal(fs.readFileSync(install.configFile, "utf8"), LEGACY_CONFIG);
  assert.deepEqual(dump(install.dbFile).migrations, []);
  assert.deepEqual(withoutColumnsAddedAtStart(dump(install.dbFile).jobs, before.jobs), before.jobs);

  const seen = startOk(install);
  assert.deepEqual(seen.tasks, LEGACY_TASKS);
});

test("a copy of config.json whose database copy was deleted is never taken for this upgrade's", () => {
  const install = legacyInstall("lost-db-copy");
  startOk(install);
  const firstCopy = fs.readFileSync(`${install.configFile}.pre-tables.bak`, "utf8");
  fs.copyFileSync(`${install.dbFile}.pre-tables.bak`, install.dbFile);
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(install.dbFile + suffix, { force: true });
  fs.rmSync(`${install.dbFile}.pre-tables.bak`);
  const config = JSON.parse(LEGACY_CONFIG);
  config.tasks.push({ ...LEGACY_TASKS[0], id: 7, target_lang: "German", lang_code: "deu" });
  config._next_task_id = 8;
  fs.writeFileSync(install.configFile, JSON.stringify(config));

  const seen = startOk(install);

  assert.equal(fs.readFileSync(`${install.configFile}.pre-tables.bak`, "utf8"), firstCopy);
  const [configCopy, ...moreConfig] = laterCopies(install.configFile);
  assert.deepEqual(moreConfig, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(configCopy, "utf8")), config);
  assert.ok(seen.log.includes(`Saved config.json as ${configCopy}`), seen.log);
  assert.doesNotMatch(seen.log, /held task and playlist lists again/);
});

test("playlist items an older version added after a stopped upgrade get a new rollback copy", () => {
  const install = legacyInstall("items-after-crash");
  start(install, { CRASH_AT_COMMIT: "1" });
  const db = new Database(install.dbFile);
  db.exec("DROP TRIGGER crash_at_commit");
  db.prepare(
    "INSERT INTO youtube_playlist_items (playlist_id, video_id, position, first_seen_at) VALUES (?, 'aaaaaaaaaa1', 1, '2026-11-03T00:00:00Z')",
  ).run(PLAYLIST_B);
  db.close();

  startOk(install);

  const [dbCopy, ...more] = laterCopies(install.dbFile);
  assert.deepEqual(more, []);
  assert.ok(dbCopy, "a new copy holds the added item");
  assert.equal(dump(dbCopy).items.length, dump(`${install.dbFile}.pre-tables.bak`).items.length + 1);
});
