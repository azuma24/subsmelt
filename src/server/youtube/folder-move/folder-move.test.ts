import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
  config,
  db,
  deps,
  FRENCH,
  follow,
  intent,
  jobRow,
  listing,
  MEDIA,
  NOTES,
  ORIGINALS,
  active,
  SERENITY,
  store,
  T0,
  videoRow,
} from "./folder-move.fixtures.js";

const { caseKey } = await import("../../media-paths.js");
const { createJob, getJobBySrtAndTask, countOpenJobsForSubtitle } = await import("../../db.js");
const { findPlaylist } = await import("../playlists.js");
const { inFlightTranscriptions } = await import("../../transcription/in-flight.js");
const { moveFolder, planFolderMove } = await import("./index.js");
const { refusalAnswer } = await import("./answers.js");
const { renameLegacyDownloads } = await import("../rename-downloads.js");

test("renaming the folder moves media, transcripts, translations and notes, and every stored path follows", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  fs.mkdirSync(path.join(ORIGINALS, "YouTube", "Latest"), { recursive: true });
  fs.writeFileSync(path.join(ORIGINALS, "YouTube", "Latest", path.basename(video.transcript)), "original");
  config.setSetting(
    "correction_rule_sets",
    JSON.stringify([{ id: "r", name: "Serenity", enabled: true, paths: ["YouTube/Latest"], rules: [] }]),
  );

  const outcome = await moveFolder(deps, SERENITY, "  Serenity - Latest ");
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
  assert.equal(intent.readIntent(SERENITY), null);
});

test("each moved note reaches the change feed as an upsert naming its previous path", async () => {
  follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  const head = store.journal.head();
  assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "moved");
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

test("a pending job of the playlist still finds its transcript, and its video still waits for it", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  db.prepare("UPDATE jobs SET status = 'pending', output_claim = NULL WHERE id = ?").run(video.jobId);
  db.prepare("UPDATE youtube_videos SET status = 'translating' WHERE video_id = 'serenity001'").run();
  assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "moved");
  const job = jobRow(video.jobId);
  assert.ok(fs.existsSync(job.srt_path) && fs.existsSync(job.video_path));
  assert.equal(job.output_claim, null);
  assert.equal(countOpenJobsForSubtitle(path.join(MEDIA, videoRow("serenity001").subtitle_path)), 1);
});

test("renaming back to the old name works, and so does a change of case only", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "moved");
  assert.equal((await moveFolder(deps, SERENITY, "Latest")).kind, "moved");
  assert.equal(path.join(MEDIA, videoRow("serenity001").media_path), video.media);
  assert.ok(fs.existsSync(video.media) && fs.existsSync(video.note));

  assert.equal((await moveFolder(deps, SERENITY, "latest")).kind, "moved");
  assert.deepEqual(listing(path.join(MEDIA, "YouTube")), ["latest"]);
  assert.deepEqual(listing(NOTES), ["latest"]);
  assert.equal(videoRow("serenity001").media_path, "YouTube/latest/Talk serenity001 [serenity001].m4a");
  assert.ok(fs.existsSync(path.join(MEDIA, videoRow("serenity001").media_path)));
});

test("a folder two follows share is split: only this follow's files, rows and notes move", async () => {
  const [mine] = follow(SERENITY, "Latest", ["serenity001"]);
  const [theirs] = follow(ANCHOR, "Latest", ["anchor00001"]);
  db.prepare("UPDATE youtube_videos SET channel = 'Anchor' WHERE playlist_id = ?").run(ANCHOR);
  const plan = await planFolderMove(deps, SERENITY, "Serenity - Latest");
  assert.equal(plan.mode, "split");
  assert.deepEqual(plan.sharedWith, [{ id: ANCHOR, title: "Latest", channel: "Anchor", folder: "Latest" }]);
  assert.equal((await moveFolder(deps, SERENITY, "Serenity - Latest")).kind, "moved");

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

test("a split tells two follows' downloads apart by their names, even when the titles are the same", async () => {
  const [mine] = follow(SERENITY, "Latest", ["serenity001"]);
  const [theirs] = follow(ANCHOR, "Latest", ["anchor00001"]);
  db.prepare("UPDATE youtube_videos SET title = 'Weekly update'").run();
  await renameLegacyDownloads(store);
  const shared = path.join(MEDIA, "YouTube", "Latest");
  const theirMedia = path.join(MEDIA, videoRow("anchor00001").media_path);
  const theirFiles = listing(shared)!.filter((name) => name.startsWith(`${path.basename(theirMedia, ".m4a")}.`));
  assert.equal(theirFiles.length, 4);

  assert.equal((await moveFolder(deps, SERENITY, "Serenity - Latest")).kind, "moved");

  assert.deepEqual(listing(shared), theirFiles.sort());
  assert.equal(listing(path.join(MEDIA, "YouTube", "Serenity - Latest"))?.length, 4);
  assert.ok(fs.existsSync(path.join(MEDIA, videoRow("serenity001").media_path)));
  assert.equal(path.join(MEDIA, videoRow("anchor00001").media_path), theirMedia);
  assert.equal(path.dirname(jobRow(mine.jobId).srt_path), path.join(MEDIA, "YouTube", "Serenity - Latest"));
  assert.equal(path.dirname(jobRow(theirs.jobId).srt_path), shared);
});

test("in a split, a file in a nested follow's folder keeps its place and its records, even under a moved video's id", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest/Archive", ["anchor00001"]);
  const copy = path.join(MEDIA, "YouTube", "Latest", "Archive", "Talk serenity001 [serenity001].en.srt");
  fs.writeFileSync(copy, "a copy kept with the archive");
  const job = Number(
    createJob({
      task_id: FRENCH,
      srt_path: copy,
      output_path: copy.replace(".en.srt", ".fr.srt"),
      video_path: null,
      status: "pending",
    }).lastInsertRowid,
  );

  assert.equal((await planFolderMove(deps, SERENITY, "Serenity")).mode, "split");
  assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "moved");
  assert.ok(fs.existsSync(copy));
  assert.equal(jobRow(job).srt_path, copy);
  assert.equal(videoRow("serenity001").media_path, "YouTube/Serenity/Talk serenity001 [serenity001].m4a");
});

test("a folder another follow uses, or one already holding files, is never the target", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Anchor", ["anchor00001"]);
  assert.deepEqual((await planFolderMove(deps, SERENITY, "anchor")).refusal, {
    code: "folder_in_use",
    by: { id: ANCHOR, title: "Latest", channel: null, folder: "Anchor" },
  });
  fs.mkdirSync(path.join(MEDIA, "YouTube", "Kept"));
  fs.writeFileSync(path.join(MEDIA, "YouTube", "Kept", "mine.txt"), "x");
  assert.equal((await planFolderMove(deps, SERENITY, "Kept")).refusal?.code, "target_exists");
  const refused = await moveFolder(deps, SERENITY, "Kept");
  assert.equal(refused.kind, "refused");
  assert.ok(fs.existsSync(path.join(MEDIA, "YouTube", "Latest", "Talk serenity001 [serenity001].m4a")));

  fs.rmSync(path.join(MEDIA, "YouTube", "Kept", "mine.txt"));
  assert.equal((await moveFolder(deps, SERENITY, "Kept")).kind, "moved");
});

test("a name that is not one safe folder segment is refused with the rule it breaks", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  for (const name of ["a/b", "..", "x:y", "NUL", "", "é".repeat(81)])
    assert.equal((await planFolderMove(deps, SERENITY, name)).refusal?.code, "invalid_name", name);
  assert.equal((await planFolderMove(deps, SERENITY, "Latest")).refusal?.code, "same_folder");
});

test("the move is refused while a download, subtitles, a transcription or a translation of the playlist runs", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  const busy = async () => {
    const refusal = (await planFolderMove(deps, SERENITY, "Serenity")).refusal;
    return refusal?.code === "busy" ? refusal.work.map((w) => [w.kind, w.titles]) : refusal;
  };
  db.prepare("UPDATE youtube_videos SET status = 'downloading' WHERE video_id = 'serenity002'").run();
  assert.deepEqual(await busy(), [["download", ["Talk serenity002"]]]);
  db.prepare("UPDATE youtube_videos SET status = 'done' WHERE video_id = 'serenity002'").run();

  active.add("serenity001");
  assert.deepEqual(await busy(), [["subtitles", ["Talk serenity001"]]]);
  active.clear();

  inFlightTranscriptions.set(video.media, new AbortController());
  assert.deepEqual(await busy(), [["transcription", ["Talk serenity001 [serenity001].m4a"]]]);
  inFlightTranscriptions.clear();

  db.prepare("UPDATE jobs SET status = 'translating' WHERE id = ?").run(video.jobId);
  assert.deepEqual(await busy(), [["translation", ["Talk serenity001 [serenity001].en.srt"]]]);
  const refused = await moveFolder(deps, SERENITY, "Serenity");
  assert.equal(refused.kind, "refused");
  assert.ok(fs.existsSync(video.media));
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(video.jobId);
  assert.equal(await busy(), null);
});

test("a busy refusal counts every title it does not name", async () => {
  const ids = ["serenity001", "serenity002", "serenity003", "serenity004", "serenity005"];
  follow(SERENITY, "Latest", ids);
  db.prepare("UPDATE youtube_videos SET status = 'downloading'").run();
  const refusal = (await planFolderMove(deps, SERENITY, "Serenity")).refusal;
  assert.equal(refusal?.code, "busy");
  assert.equal(refusal?.code === "busy" && refusal.work[0]?.count, 5);
  assert.match(
    refusalAnswer(refusal!).error,
    /downloading Talk serenity001, Talk serenity002, Talk serenity003 and 2 more\./,
  );
});

test("a refusal names a follow that shares the title by its channel", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Anchor", ["anchor00001"]);
  db.prepare("UPDATE youtube_videos SET channel = 'Anchor' WHERE playlist_id = ?").run(ANCHOR);
  const refusal = (await planFolderMove(deps, SERENITY, "anchor")).refusal;
  assert.deepEqual(refusal, {
    code: "folder_in_use",
    by: { id: ANCHOR, title: "Latest", channel: "Anchor", folder: "Anchor" },
  });
  assert.equal(refusalAnswer(refusal!).error, "Latest (Anchor) already saves into that folder");
});

test("correction backups already where the new folder's go are kept, and this folder's join them", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  const backups = (folder: string) => path.join(ORIGINALS, "YouTube", folder);
  fs.mkdirSync(backups("Latest"), { recursive: true });
  fs.writeFileSync(path.join(backups("Latest"), "Talk serenity001 [serenity001].en.srt"), "original");
  fs.mkdirSync(backups("Serenity"), { recursive: true });
  fs.writeFileSync(path.join(backups("Serenity"), "Gone talk [gone0000001].en.srt"), "older");

  assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "moved");
  assert.deepEqual(listing(backups("Serenity")), [
    "Gone talk [gone0000001].en.srt",
    "Talk serenity001 [serenity001].en.srt",
  ]);
  assert.deepEqual(listing(backups("Latest")) ?? [], []);
});

test("a correction backup that would replace one of the same name keeps the move from starting", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  const name = path.basename(video.transcript);
  for (const folder of ["Latest", "Serenity"]) {
    fs.mkdirSync(path.join(ORIGINALS, "YouTube", folder), { recursive: true });
    fs.writeFileSync(path.join(ORIGINALS, "YouTube", folder, name), folder);
  }
  assert.deepEqual((await planFolderMove(deps, SERENITY, "Serenity")).refusal, {
    code: "backup_in_the_way",
    path: `YouTube/Serenity/${name}`,
  });
  assert.equal(fs.readFileSync(path.join(ORIGINALS, "YouTube", "Serenity", name), "utf8"), "Serenity");
});

test("rows that point into a folder missing from disk are not moved", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  fs.rmSync(path.join(MEDIA, "YouTube", "Latest"), { recursive: true });
  assert.equal((await planFolderMove(deps, SERENITY, "Serenity")).refusal?.code, "source_missing");
});

test("a file where the new folder would go is refused before anything moves", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  fs.writeFileSync(path.join(NOTES, "Serenity"), "in the way");
  assert.deepEqual((await planFolderMove(deps, SERENITY, "Serenity")).refusal, {
    code: "target_exists",
    path: "Serenity",
  });
});

test("the Library's settings for the folder move with it", async () => {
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
    assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "moved");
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

test("a folder inside another keeps its parent when renamed", async () => {
  follow(SERENITY, "Channels/Latest", ["serenity001"]);
  const outcome = await moveFolder(deps, SERENITY, "Serenity");
  assert.equal(outcome.kind, "moved");
  assert.equal(findPlaylist(SERENITY)?.folder, "Channels/Serenity");
  assert.equal(videoRow("serenity001").media_path, "YouTube/Channels/Serenity/Talk serenity001 [serenity001].m4a");
  assert.ok(fs.existsSync(path.join(NOTES, "Channels", "Serenity", "Talk serenity001 (serenity001).md")));
});

test("Library settings left at the new folder's name keep the move from starting", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  db.prepare(
    `INSERT INTO folder_settings (path, automation, source_kind, no_subtitle, without_video)
     VALUES ('YouTube/Serenity', 'manual', 'inherit', 'inherit', 'inherit')`,
  ).run();
  try {
    assert.deepEqual((await planFolderMove(deps, SERENITY, "Serenity")).refusal, {
      code: "target_has_records",
      path: "YouTube/Serenity",
    });
  } finally {
    db.prepare("DELETE FROM folder_settings").run();
  }
});

test("a split also moves a note saved under the video id alone", async () => {
  follow(SERENITY, "Latest", ["serenity001"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  const bare = path.join(NOTES, "Latest", "serenity001.md");
  fs.renameSync(videoRow("serenity001").note_path, bare);
  store.setNotePath("serenity001", bare, T0, NOTES);
  assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "moved");
  assert.deepEqual(listing(path.join(NOTES, "Serenity")), ["serenity001.md"]);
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
  "extracted_subtitles.path": "rewritten",
  "extracted_subtitles.video_path": "rewritten",
  "embedded_extractions.video_path": "rewritten",
  "embedded_probes.path": "a cache; the next look reads the video again",
  "transcript_cleanups.srt_path": "rewritten after the move commits, repeatable",
  "youtube_note_changes.note_path": "append-only history; the move adds events",
  "youtube_note_changes.previous_note_path": "append-only history; the move adds events",
};

test("every stored path column is one the folder move rewrites or leaves on purpose", async () => {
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
