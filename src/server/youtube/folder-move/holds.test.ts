import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
  db,
  deps,
  follow,
  FRENCH,
  intent,
  jobRow,
  MEDIA,
  ORIGINALS,
  SERENITY,
} from "./folder-move.fixtures.js";

const { claimPendingJob, createJob, getJob } = await import("../../db.js");
const { rewriteSubtitleFile } = await import("../../corrections.js");
const { removeDeadJobs } = await import("../../dead-jobs.js");
const { folderMoveHolding, folderMoveOfPlaylist, HeldByFolderMove } = await import("../../folder-move-lock.js");
const queue = await import("../../queue.js");
const { scanFolder } = await import("../../scanner.js");
const { withTranscriptionRun } = await import("../../transcription/runtime.js");
const { writeSubtitleFile } = await import("../../translator/cue-edits.js");
const { exportNoteForVideo, NoteExportError } = await import("../note-export.js");
const { findPlaylist } = await import("../playlists.js");
const { forgetFolderMove, moveFolder } = await import("./index.js");
const { buildMove } = await import("./plan.js");

const LATEST = path.join(MEDIA, "YouTube", "Latest");
const SERENITY_DIR = path.join(MEDIA, "YouTube", "Serenity");

async function stoppedSplitMove() {
  const serenity = follow(SERENITY, "Latest", ["serenity001"]);
  const anchor = follow(ANCHOR, "Latest", ["anchor00001"]);
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  return { serenity: serenity[0]!, anchor: anchor[0]! };
}

test("a stopped move holds its own files and its new folder, by the record alone, and nothing else", async () => {
  const { serenity, anchor } = await stoppedSplitMove();
  for (const held of [
    serenity.media,
    serenity.transcript,
    serenity.translation,
    serenity.translation.toUpperCase(),
    path.join(SERENITY_DIR, "anything.srt"),
    path.join(SERENITY_DIR, "deeper", "anything.srt"),
    path.join(ORIGINALS, "YouTube", "Latest", path.basename(serenity.transcript)),
  ])
    assert.equal(folderMoveHolding(held)?.playlistId, SERENITY, held);
  for (const free of [
    anchor.media,
    anchor.translation,
    path.join(LATEST, "stray.srt"),
    path.join(MEDIA, "YouTube", "Serenity talks", "x.srt"),
    path.join(MEDIA, "Films", "Talk serenity001 [serenity001].srt"),
  ])
    assert.equal(folderMoveHolding(free), null, free);
  assert.equal(folderMoveHolding(serenity.media)?.title, "Latest");
  assert.equal(folderMoveOfPlaylist(SERENITY)?.playlistId, SERENITY);
  assert.equal(folderMoveOfPlaylist(ANCHOR), null);

  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "forgotten");
  assert.equal(folderMoveHolding(serenity.media), null, "the hold goes with the record");
});

test("a record that cannot be read holds both of its folders whole", async () => {
  const { serenity, anchor } = await stoppedSplitMove();
  db.prepare("UPDATE youtube_folder_moves SET move = '{not json'").run();
  for (const held of [serenity.media, anchor.media, path.join(SERENITY_DIR, "x.srt")])
    assert.equal(folderMoveHolding(held)?.playlistId, SERENITY, held);
  assert.equal(folderMoveHolding(path.join(MEDIA, "Films", "x.srt")), null);
});

test("the queue leaves a waiting job on a held file alone and still runs the next one", async () => {
  const { serenity, anchor } = await stoppedSplitMove();
  const waiting = (video: typeof serenity) => {
    db.prepare("UPDATE jobs SET status = 'pending' WHERE id = ?").run(video.jobId);
    return video.jobId;
  };
  const held = waiting(serenity);
  const free = waiting(anchor);

  await queue.processQueue();

  assert.deepEqual([getJob(held)?.status, getJob(free)?.status], ["pending", "skipped"]);
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "forgotten");
  await queue.processQueue();
  assert.equal(getJob(held)?.status, "skipped", "it runs once the move is over");
});

test("a claim skips held jobs in queue order without waiting", async () => {
  const { serenity, anchor } = await stoppedSplitMove();
  db.prepare("UPDATE jobs SET status = 'pending', priority = 9 WHERE id = ?").run(serenity.jobId);
  db.prepare("UPDATE jobs SET status = 'pending' WHERE id = ?").run(anchor.jobId);
  const skip = (job: { srt_path: string }) => folderMoveHolding(job.srt_path) !== null;
  assert.equal(claimPendingJob(null, skip)?.id, anchor.jobId);
  assert.equal(claimPendingJob(null, skip), null);
  assert.equal(getJob(serenity.jobId)?.status, "pending");
});

test("no subtitle of a held file is written, corrected or transcribed, and each refusal names the playlist", async () => {
  const { serenity, anchor } = await stoppedSplitMove();
  const named = /The folder of the playlist Latest is being moved and the move has not finished/;

  assert.throws(() => writeSubtitleFile(serenity.translation, "edited", MEDIA), HeldByFolderMove);
  assert.throws(() => writeSubtitleFile(path.join(SERENITY_DIR, "new.fr.srt"), "new", MEDIA), named);
  assert.match(rewriteSubtitleFile(serenity.transcript, () => "corrected").error ?? "", named);
  await assert.rejects(
    withTranscriptionRun(serenity.media, undefined, async () => "ran"),
    named,
  );
  assert.equal(fs.readFileSync(serenity.translation, "utf8"), "serenity001");
  assert.equal(fs.readFileSync(serenity.transcript, "utf8"), "serenity001");

  writeSubtitleFile(anchor.translation, "edited", MEDIA);
  assert.equal(fs.readFileSync(anchor.translation, "utf8"), "edited", "the other playlist in the folder is free");
  assert.equal(await withTranscriptionRun(anchor.media, undefined, async () => "ran"), "ran");
});

test("a note of a playlist whose move has not finished is not written", async () => {
  const { serenity } = await stoppedSplitMove();
  const before = fs.readFileSync(serenity.note, "utf8");
  await assert.rejects(exportNoteForVideo(deps, "serenity001"), (error: unknown) => {
    assert.ok(error instanceof NoteExportError);
    assert.equal(error.kind, "folder_move");
    assert.match(error.message, /playlist Latest/);
    return true;
  });
  assert.equal(fs.readFileSync(serenity.note, "utf8"), before);
});

test("a job whose file the move has taken to the other folder is not removed as dead", async () => {
  const { serenity } = await stoppedSplitMove();
  fs.mkdirSync(SERENITY_DIR, { recursive: true });
  fs.renameSync(serenity.transcript, path.join(SERENITY_DIR, path.basename(serenity.transcript)));
  fs.renameSync(serenity.translation, path.join(SERENITY_DIR, path.basename(serenity.translation)));

  assert.equal(removeDeadJobs([{ id: serenity.jobId, ...jobRow(serenity.jobId) }], "scan"), 0);
  await scanFolder(true);

  assert.ok(getJob(serenity.jobId));
});

test("a scan that a move overlaps reads the library again, so it names files where the move left them", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  const stat = fs.promises.stat;
  let release = () => {};
  const walked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gate: Promise<void> | null = null;
  fs.promises.stat = (async (...args: Parameters<typeof stat>) => {
    gate ??= walked;
    await gate;
    return stat(...args);
  }) as typeof stat;
  try {
    const scanning = scanFolder(true);
    while (!gate) await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "moved");
    release();
    const scan = await scanning;
    const known = [...Object.keys(scan.jobRowMtimes ?? {}), ...(scan.missingJobPaths ?? [])];
    assert.ok(known.length > 0, "the scan knows the playlist's job");
    for (const file of known) assert.ok(fs.existsSync(file), `${file} is on disk`);
    assert.equal(known.includes(video!.transcript), false);
  } finally {
    fs.promises.stat = stat;
  }
});

test("a job added for a file in the queue's way is still created for other folders during a move", async () => {
  await stoppedSplitMove();
  const films = path.join(MEDIA, "Films");
  fs.mkdirSync(films, { recursive: true });
  const srt = path.join(films, "Tide.en.srt");
  fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:02,000\nhello\n");
  const job = createJob({
    task_id: FRENCH,
    srt_path: srt,
    output_path: path.join(films, "Tide.fr.srt"),
    video_path: null,
  });
  assert.equal(
    claimPendingJob(null, (row) => folderMoveHolding(row.srt_path) !== null)?.id,
    Number(job.lastInsertRowid),
  );
});

test("the pass that dates downloads at a start leaves the files of a stopped move as the move listed them", async () => {
  const { dateDownloadedMedia } = await import("../media-dates.js");
  const { folderMoveReport } = await import("./index.js");
  const [serenity] = follow(SERENITY, "Latest", ["serenity001"]);
  const [anchor] = follow(ANCHOR, "Latest", ["anchor00001"]);
  for (const video of [serenity!, anchor!])
    fs.writeFileSync(video.media.replace(/\.m4a$/, ".info.json"), JSON.stringify({ timestamp: 1_700_000_000 }));
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  const listed = fs.statSync(serenity!.media).mtimeMs;

  const dating = await dateDownloadedMedia(deps.store);

  assert.equal(dating.dated, 1, "the other playlist's file is dated");
  assert.equal(fs.statSync(anchor!.media).mtimeMs, 1_700_000_000_000);
  assert.equal(fs.statSync(serenity!.media).mtimeMs, listed);
  assert.equal((await folderMoveReport(deps, SERENITY))?.canFinish, true);
});
