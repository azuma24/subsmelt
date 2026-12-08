import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-folder-move-"));
process.env.CONFIG_DIR = path.join(tmp, "config");
process.env.DATA_DIR = path.join(tmp, "data");
process.env.MEDIA_DIR = path.join(tmp, "media");
const MEDIA = path.join(tmp, "media");
const NOTES = path.join(tmp, "notes");
const ORIGINALS = path.join(tmp, "data", "corrections-originals");
const T0 = "2026-12-08T10:00:00.000Z";

const db = (await import("../../db.js")).default;
const config = await import("../../config.js");
const { caseKey } = await import("../../media-paths.js");
const { createJob, getJobBySrtAndTask, countOpenJobsForSubtitle } = await import("../../db.js");
const { recordUsage } = await import("../../usage.js");
const { defaultPlaylistFields, findPlaylist, readPlaylists, removePlaylist, savePlaylist } = await import(
  "../playlists.js"
);
const { YoutubeStore } = await import("../store.js");
const { inFlightTranscriptions } = await import("../../transcription/in-flight.js");
const { moveFolder, planFolderMove, resumeFolderMove } = await import("./index.js");
const intent = await import("./intent.js");
const { applySteps } = await import("./steps.js");
const { buildMove, rootsOf } = await import("./plan.js");

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const store = new YoutubeStore(db, { notesRoot: NOTES });
const active = new Set<string>();
const deps = { store, worker: { activeVideos: () => active } };
const FRENCH = Number(
  config.createTask({
    source_lang: "Automatic",
    target_lang: "French",
    output_pattern: "{{name}}.fr.srt",
    lang_code: "fr",
  }).lastInsertRowid,
);
const SERENITY = "PLserenity000001";
const ANCHOR = "PLanchor00000001";

interface Seeded {
  media: string;
  transcript: string;
  translation: string;
  note: string;
  jobId: number;
}

function seedVideo(playlistId: string, folder: string, videoId: string): Seeded {
  const dir = path.join(MEDIA, "YouTube", folder);
  fs.mkdirSync(dir, { recursive: true });
  const stem = path.join(dir, `Talk ${videoId} [${videoId}]`);
  const files = { media: `${stem}.m4a`, transcript: `${stem}.en.srt`, translation: `${stem}.fr.srt` };
  for (const file of [...Object.values(files), `${stem}.info.json`]) fs.writeFileSync(file, videoId);
  const rel = (file: string) => path.relative(MEDIA, file).split(path.sep).join("/");
  db.prepare(
    `INSERT INTO youtube_videos (video_id, playlist_id, title, status, media_path, subtitle_path, created_at, updated_at)
     VALUES (?, ?, ?, 'done', ?, ?, ?, ?)`,
  ).run(videoId, playlistId, `Talk ${videoId}`, rel(files.media), rel(files.transcript), T0, T0);
  const job = createJob({
    task_id: FRENCH,
    srt_path: files.transcript,
    output_path: files.translation,
    video_path: files.media,
    status: "done",
  });
  const jobId = Number(job.lastInsertRowid);
  db.prepare("UPDATE jobs SET output_claim = ? WHERE id = ?").run(caseKey(files.translation), jobId);
  recordUsage({
    kind: "chunk",
    connection: { id: "c", label: "c", provider: "local", model: "m" },
    jobId,
    src: files.transcript,
    srtName: path.basename(files.transcript),
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  });
  const noteDir = path.join(NOTES, folder);
  fs.mkdirSync(noteDir, { recursive: true });
  const note = path.join(noteDir, `Talk ${videoId} (${videoId}).md`);
  fs.writeFileSync(note, `note ${videoId}`);
  store.setNotePath(videoId, note, T0, NOTES);
  return { ...files, note, jobId };
}

function follow(id: string, folder: string, videoIds: string[]): Seeded[] {
  savePlaylist({ id, title: "Latest", youtubeTitle: "Latest", ...defaultPlaylistFields(folder) });
  return videoIds.map((videoId) => seedVideo(id, folder, videoId));
}

const videoRow = (videoId: string) =>
  db.prepare("SELECT media_path, subtitle_path, note_path FROM youtube_videos WHERE video_id = ?").get(videoId) as {
    media_path: string;
    subtitle_path: string;
    note_path: string;
  };
const jobRow = (id: number) =>
  db.prepare("SELECT srt_path, output_path, video_path, output_claim FROM jobs WHERE id = ?").get(id) as {
    srt_path: string;
    output_path: string;
    video_path: string;
    output_claim: string;
  };
const listing = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);

beforeEach(() => {
  for (const followed of readPlaylists()) removePlaylist(followed.id);
  for (const table of ["jobs", "llm_usage", "youtube_note_changes", "youtube_playlist_items", "youtube_videos"])
    db.prepare(`DELETE FROM ${table}`).run();
  intent.clearIntent();
  for (const dir of [MEDIA, NOTES, ORIGINALS]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(NOTES, { recursive: true });
  active.clear();
  inFlightTranscriptions.clear();
});

test("renaming the folder moves media, transcripts, translations and notes, and every stored path follows", () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  fs.mkdirSync(path.join(ORIGINALS, "YouTube", "Latest"), { recursive: true });
  fs.writeFileSync(path.join(ORIGINALS, "YouTube", "Latest", path.basename(video.transcript)), "original");
  config.setSetting(
    "correction_rule_sets",
    JSON.stringify([{ id: "r", name: "Serenity", enabled: true, paths: ["YouTube/Latest"], rules: [] }]),
  );

  const outcome = moveFolder(deps, SERENITY, "  Serenity - Latest ");
  assert.equal(outcome.kind, "moved", JSON.stringify(outcome));
  assert.equal(findPlaylist(SERENITY)?.folder, "Serenity - Latest");
  assert.equal(listing(path.join(MEDIA, "YouTube", "Latest")), null);
  assert.equal(listing(path.join(NOTES, "Latest")), null);
  const moved = (file: string) =>
    file.replace(`${path.sep}Latest${path.sep}`, `${path.sep}Serenity - Latest${path.sep}`);
  for (const file of [video.media, video.transcript, video.translation, video.note])
    assert.ok(fs.existsSync(moved(file)), file);
  assert.ok(fs.existsSync(path.join(ORIGINALS, "YouTube", "Serenity - Latest", path.basename(video.transcript))));

  const row = videoRow("serenity001");
  assert.equal(path.join(MEDIA, row.media_path), moved(video.media));
  assert.equal(path.join(MEDIA, row.subtitle_path), moved(video.transcript));
  assert.equal(row.note_path, moved(video.note));
  assert.deepEqual(jobRow(video.jobId), {
    srt_path: moved(video.transcript),
    output_path: moved(video.translation),
    video_path: moved(video.media),
    output_claim: caseKey(moved(video.translation)),
  });
  assert.equal(getJobBySrtAndTask(path.join(MEDIA, row.subtitle_path), FRENCH)?.id, video.jobId);
  const usage = db.prepare("SELECT src FROM llm_usage").pluck().all();
  assert.deepEqual(usage, [moved(video.transcript)]);
  const rules = JSON.parse(config.getSetting("correction_rule_sets"));
  assert.deepEqual(rules[0].paths, ["YouTube/Serenity - Latest"]);
  assert.equal(intent.readIntent(), null);
});

test("each moved note reaches the change feed as an upsert naming its previous path", () => {
  follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  const head = store.journal.head();
  assert.equal(moveFolder(deps, SERENITY, "Serenity").kind, "moved");
  const events = store.journal.page(head, 100).changes;
  assert.deepEqual(
    events.map((e) => [e.kind, e.videoId, e.notePath, e.previousNotePath]),
    [
      [
        "upsert",
        "serenity001",
        "Serenity/Talk serenity001 (serenity001).md",
        "Latest/Talk serenity001 (serenity001).md",
      ],
      [
        "upsert",
        "serenity002",
        "Serenity/Talk serenity002 (serenity002).md",
        "Latest/Talk serenity002 (serenity002).md",
      ],
    ],
  );
});

test("a pending job of the playlist still finds its transcript, and its video still waits for it", () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  db.prepare("UPDATE jobs SET status = 'pending', output_claim = NULL WHERE id = ?").run(video.jobId);
  db.prepare("UPDATE youtube_videos SET status = 'translating' WHERE video_id = 'serenity001'").run();
  assert.equal(moveFolder(deps, SERENITY, "Serenity").kind, "moved");
  const job = jobRow(video.jobId);
  assert.ok(fs.existsSync(job.srt_path) && fs.existsSync(job.video_path));
  assert.equal(job.output_claim, null);
  assert.equal(countOpenJobsForSubtitle(path.join(MEDIA, videoRow("serenity001").subtitle_path)), 1);
});

test("renaming back to the old name works, and so does a change of case only", () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  assert.equal(moveFolder(deps, SERENITY, "Serenity").kind, "moved");
  assert.equal(moveFolder(deps, SERENITY, "Latest").kind, "moved");
  assert.equal(path.join(MEDIA, videoRow("serenity001").media_path), video.media);
  assert.ok(fs.existsSync(video.media) && fs.existsSync(video.note));

  assert.equal(moveFolder(deps, SERENITY, "latest").kind, "moved");
  assert.deepEqual(listing(path.join(MEDIA, "YouTube")), ["latest"]);
  assert.deepEqual(listing(NOTES), ["latest"]);
  assert.equal(videoRow("serenity001").media_path, "YouTube/latest/Talk serenity001 [serenity001].m4a");
  assert.ok(fs.existsSync(path.join(MEDIA, videoRow("serenity001").media_path)));
});

test("a folder two follows share is split: only this follow's files, rows and notes move", () => {
  const [mine] = follow(SERENITY, "Latest", ["serenity001"]);
  const [theirs] = follow(ANCHOR, "Latest", ["anchor00001"]);
  const plan = planFolderMove(deps, SERENITY, "Serenity - Latest");
  assert.equal(plan.mode, "split");
  assert.deepEqual(plan.sharedWith, [{ id: ANCHOR, title: "Latest" }]);
  assert.equal(moveFolder(deps, SERENITY, "Serenity - Latest").kind, "moved");

  assert.deepEqual(listing(path.join(MEDIA, "YouTube", "Latest")), [
    "Talk anchor00001 [anchor00001].en.srt",
    "Talk anchor00001 [anchor00001].fr.srt",
    "Talk anchor00001 [anchor00001].info.json",
    "Talk anchor00001 [anchor00001].m4a",
  ]);
  assert.equal(listing(path.join(MEDIA, "YouTube", "Serenity - Latest"))?.length, 4);
  assert.deepEqual(listing(path.join(NOTES, "Latest")), ["Talk anchor00001 (anchor00001).md"]);
  assert.deepEqual(listing(path.join(NOTES, "Serenity - Latest")), ["Talk serenity001 (serenity001).md"]);
  assert.equal(path.join(MEDIA, videoRow("anchor00001").media_path), theirs.media);
  assert.equal(jobRow(theirs.jobId).srt_path, theirs.transcript);
  assert.notEqual(jobRow(mine.jobId).srt_path, mine.transcript);
  assert.equal(findPlaylist(ANCHOR)?.folder, "Latest");
});

test("a folder another follow uses, or one already holding files, is never the target", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Anchor", ["anchor00001"]);
  assert.deepEqual(planFolderMove(deps, SERENITY, "anchor").refusal, {
    code: "folder_in_use",
    by: { id: ANCHOR, title: "Latest" },
  });
  fs.mkdirSync(path.join(MEDIA, "YouTube", "Kept"));
  fs.writeFileSync(path.join(MEDIA, "YouTube", "Kept", "mine.txt"), "x");
  assert.equal(planFolderMove(deps, SERENITY, "Kept").refusal?.code, "target_exists");
  const refused = moveFolder(deps, SERENITY, "Kept");
  assert.equal(refused.kind, "refused");
  assert.ok(fs.existsSync(path.join(MEDIA, "YouTube", "Latest", "Talk serenity001 [serenity001].m4a")));

  fs.rmSync(path.join(MEDIA, "YouTube", "Kept", "mine.txt"));
  assert.equal(moveFolder(deps, SERENITY, "Kept").kind, "moved");
});

test("a name that is not one safe folder segment is refused with the rule it breaks", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  for (const name of ["a/b", "..", "x:y", "NUL", "", "é".repeat(81)])
    assert.equal(planFolderMove(deps, SERENITY, name).refusal?.code, "invalid_name", name);
  assert.equal(planFolderMove(deps, SERENITY, "Latest").refusal?.code, "same_folder");
});

test("the move is refused while a download, subtitles, a transcription or a translation of the playlist runs", () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  const busy = () => {
    const refusal = planFolderMove(deps, SERENITY, "Serenity").refusal;
    return refusal?.code === "busy" ? refusal.work.map((w) => [w.kind, w.titles]) : refusal;
  };
  db.prepare("UPDATE youtube_videos SET status = 'downloading' WHERE video_id = 'serenity002'").run();
  assert.deepEqual(busy(), [["download", ["Talk serenity002"]]]);
  db.prepare("UPDATE youtube_videos SET status = 'done' WHERE video_id = 'serenity002'").run();

  active.add("serenity001");
  assert.deepEqual(busy(), [["subtitles", ["Talk serenity001"]]]);
  active.clear();

  inFlightTranscriptions.set(video.media, new AbortController());
  assert.deepEqual(busy(), [["transcription", ["Talk serenity001 [serenity001].m4a"]]]);
  inFlightTranscriptions.clear();

  db.prepare("UPDATE jobs SET status = 'translating' WHERE id = ?").run(video.jobId);
  assert.deepEqual(busy(), [["translation", ["Talk serenity001 [serenity001].en.srt"]]]);
  const refused = moveFolder(deps, SERENITY, "Serenity");
  assert.equal(refused.kind, "refused");
  assert.ok(fs.existsSync(video.media));
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(video.jobId);
  assert.equal(busy(), null);
});

test("rows that point into a folder missing from disk are not moved", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  fs.rmSync(path.join(MEDIA, "YouTube", "Latest"), { recursive: true });
  assert.equal(planFolderMove(deps, SERENITY, "Serenity").refusal?.code, "source_missing");
});

test("a move cut short after any rename is finished by the next start, and finishing twice changes nothing", () => {
  for (const renamesBeforeCrash of [0, 1, 2, 3]) {
    for (const followed of readPlaylists()) removePlaylist(followed.id);
    db.prepare("DELETE FROM jobs").run();
    db.prepare("DELETE FROM youtube_videos").run();
    for (const dir of [MEDIA, NOTES, ORIGINALS]) fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(NOTES, { recursive: true });
    const [video] = follow(SERENITY, "Latest", ["serenity001"]);
    fs.mkdirSync(path.join(ORIGINALS, "YouTube", "Latest"), { recursive: true });
    fs.writeFileSync(path.join(ORIGINALS, "YouTube", "Latest", "x.srt"), "original");

    const { move } = buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
    assert.ok(move);
    intent.writeIntent(move);
    applySteps(move.steps.slice(0, renamesBeforeCrash), rootsOf(store));
    assert.equal(videoRow("serenity001").media_path, "YouTube/Latest/Talk serenity001 [serenity001].m4a");

    const resumed = resumeFolderMove(deps);
    assert.equal(resumed?.kind, "moved", `after ${renamesBeforeCrash} renames`);
    assert.equal(findPlaylist(SERENITY)?.folder, "Serenity");
    assert.ok(fs.existsSync(path.join(MEDIA, videoRow("serenity001").media_path)));
    assert.ok(fs.existsSync(videoRow("serenity001").note_path));
    assert.ok(fs.existsSync(jobRow(video.jobId).srt_path));
    assert.ok(fs.existsSync(path.join(ORIGINALS, "YouTube", "Serenity", "x.srt")));
    assert.equal(resumeFolderMove(deps), null);
  }
});

test("a move whose rename fails puts every file back and leaves the records as they were", () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  fs.chmodSync(NOTES, 0o500);
  try {
    const failed = moveFolder(deps, SERENITY, "Serenity");
    assert.equal(failed.kind, "failed");
    assert.equal(failed.kind === "failed" && failed.failure.state, "unchanged");
  } finally {
    fs.chmodSync(NOTES, 0o755);
  }
  assert.ok(fs.existsSync(video.media) && fs.existsSync(video.note));
  assert.equal(listing(path.join(MEDIA, "YouTube", "Serenity")), null);
  assert.equal(videoRow("serenity001").media_path, "YouTube/Latest/Talk serenity001 [serenity001].m4a");
  assert.equal(findPlaylist(SERENITY)?.folder, "Latest");
  assert.equal(intent.readIntent(), null);
});

test("a file where the new folder would go is refused before anything moves", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  fs.writeFileSync(path.join(NOTES, "Serenity"), "in the way");
  assert.deepEqual(planFolderMove(deps, SERENITY, "Serenity").refusal, { code: "target_exists", path: "Serenity" });
});

test("the Library's settings for the folder move with it", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  db.prepare(
    `INSERT INTO folder_settings (path, automation, new_only_since, source_kind, no_subtitle, without_video)
     VALUES ('YouTube/Latest', 'new_only', ?, 'inherit', 'inherit', 'inherit')`,
  ).run(T0);
  db.prepare("INSERT INTO folder_tasks (folder, task_id) VALUES ('YouTube/Latest', ?)").run(FRENCH);
  db.prepare("INSERT INTO folder_baseline (folder, path_key) VALUES ('YouTube/Latest', ?)").run(
    caseKey("YouTube/Latest/Talk serenity001 [serenity001].m4a"),
  );
  try {
    assert.equal(moveFolder(deps, SERENITY, "Serenity").kind, "moved");
    assert.deepEqual(db.prepare("SELECT path FROM folder_settings").pluck().all(), ["YouTube/Serenity"]);
    assert.deepEqual(db.prepare("SELECT folder, task_id FROM folder_tasks").all(), [
      { folder: "YouTube/Serenity", task_id: FRENCH },
    ]);
    assert.deepEqual(db.prepare("SELECT folder, path_key FROM folder_baseline").all(), [
      { folder: "YouTube/Serenity", path_key: caseKey("YouTube/Serenity/Talk serenity001 [serenity001].m4a") },
    ]);
  } finally {
    db.prepare("DELETE FROM folder_settings").run();
  }
});

test("a folder inside another keeps its parent when renamed", () => {
  follow(SERENITY, "Channels/Latest", ["serenity001"]);
  const outcome = moveFolder(deps, SERENITY, "Serenity");
  assert.equal(outcome.kind, "moved");
  assert.equal(findPlaylist(SERENITY)?.folder, "Channels/Serenity");
  assert.equal(videoRow("serenity001").media_path, "YouTube/Channels/Serenity/Talk serenity001 [serenity001].m4a");
  assert.ok(fs.existsSync(path.join(NOTES, "Channels", "Serenity", "Talk serenity001 (serenity001).md")));
});

test("Library settings left at the new folder's name keep the move from starting", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  db.prepare(
    `INSERT INTO folder_settings (path, automation, source_kind, no_subtitle, without_video)
     VALUES ('YouTube/Serenity', 'manual', 'inherit', 'inherit', 'inherit')`,
  ).run();
  try {
    assert.deepEqual(planFolderMove(deps, SERENITY, "Serenity").refusal, {
      code: "target_has_records",
      path: "YouTube/Serenity",
    });
  } finally {
    db.prepare("DELETE FROM folder_settings").run();
  }
});

test("a split also moves a note saved under the video id alone", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const bare = path.join(NOTES, "Latest", "serenity001.md");
  fs.renameSync(videoRow("serenity001").note_path, bare);
  store.setNotePath("serenity001", bare, T0, NOTES);
  assert.equal(moveFolder(deps, SERENITY, "Serenity").kind, "moved");
  assert.deepEqual(listing(path.join(NOTES, "Serenity")), ["serenity001.md"]);
});

test("a stopped move whose folders are away at the next start waits for them instead of guessing", () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const { move } = buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  applySteps(move.steps.slice(0, 1), rootsOf(store));
  // The media volume is not mounted yet: its folder is in neither place.
  fs.renameSync(path.join(MEDIA, "YouTube"), path.join(tmp, "unmounted"));
  const away = resumeFolderMove(deps);
  assert.equal(away?.kind === "failed" && away.failure.state, "pending");
  assert.equal(intent.readIntent()?.move.folder.to, "Serenity");

  fs.renameSync(path.join(tmp, "unmounted"), path.join(MEDIA, "YouTube"));
  assert.equal(resumeFolderMove(deps)?.kind, "moved");
  assert.ok(fs.existsSync(path.join(MEDIA, videoRow("serenity001").media_path)));
  assert.equal(intent.readIntent(), null);
});

const PATH_COLUMNS: Record<string, string> = {
  "youtube_videos.media_path": "rewritten",
  "youtube_videos.subtitle_path": "rewritten",
  "youtube_videos.note_path": "rewritten, with a journal event",
  "jobs.srt_path": "rewritten",
  "jobs.output_path": "rewritten",
  "jobs.video_path": "rewritten",
  "jobs.output_claim": "recomputed from output_path",
  "llm_usage.src": "rewritten",
  "llm_usage.srt_name": "a file name, unchanged by a folder move",
  "folder_settings.path": "moved with the folder",
  "folder_tasks.folder": "moved with the folder",
  "folder_baseline.folder": "moved with the folder",
  "folder_baseline.path_key": "moved with the folder",
  "translation_batches.folder": "moved with the folder",
  "youtube_note_changes.note_path": "append-only history; the move adds events",
  "youtube_note_changes.previous_note_path": "append-only history; the move adds events",
};

test("every stored path column is one the folder move rewrites or leaves on purpose", () => {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
  const found = tables.flatMap((table) =>
    (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[])
      .map((column) => `${table}.${column.name}`)
      .filter((column) => /path|folder|src|claim|_dir|file|^input$/i.test(column.split(".")[1]!)),
  );
  assert.deepEqual(
    found.filter((column) => !(column in PATH_COLUMNS)),
    [],
  );
});
