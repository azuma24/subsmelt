import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ANCHOR, db, deps, follow, FRENCH, intent, MEDIA, SERENITY } from "./folder-move.fixtures.js";

const { claimPendingJob, createJob, getJob, requestJobReview } = await import("../../db.js");
const { folderMoveHoldingAny } = await import("../../folder-move-lock.js");
const { removeJobPartialOutput } = await import("../../job-output.js");
const queue = await import("../../queue.js");
const { findPlaylist, savePlaylist } = await import("../playlists.js");
const { finishFolderMove, finishFolderMoveAsFound, folderMoveReport, moveFolder, planFolderMove, stoppedMove } =
  await import("./index.js");
const { buildMove } = await import("./plan.js");

const LATEST = path.join(MEDIA, "YouTube", "Latest");
const SERENITY_DIR = path.join(MEDIA, "YouTube", "Serenity");
const name = (videoId: string, ext: string) => `Talk ${videoId} [${videoId}].${ext}`;

async function stoppedSplitMove(videoIds = ["serenity001"]) {
  const serenity = follow(SERENITY, "Latest", videoIds);
  const anchor = follow(ANCHOR, "Latest", ["anchor00001"]);
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  return { serenity: serenity[0]!, anchor: anchor[0]!, move };
}

test("the queue leaves a job alone when only its video is in a folder a move holds", async () => {
  const { serenity } = await stoppedSplitMove();
  const subs = path.join(MEDIA, "Subs");
  fs.mkdirSync(subs, { recursive: true });
  const job = (video: string) => {
    const srt = path.join(subs, `${path.basename(video)}.en.srt`);
    fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
    // Its translation is there already, so a job the queue takes is over at once.
    fs.writeFileSync(srt.replace(".en.srt", ".fr.srt"), "1\n00:00:01,000 --> 00:00:02,000\nBonjour\n");
    const made = createJob({
      task_id: FRENCH,
      srt_path: srt,
      output_path: srt.replace(".en.srt", ".fr.srt"),
      video_path: video,
      status: "pending",
    });
    return Number(made.lastInsertRowid);
  };
  const held = job(serenity.media);
  const free = job(path.join(subs, "Keel.m4a"));

  await queue.processQueue();

  assert.deepEqual(
    [getJob(held)?.status, getJob(free)?.status],
    ["pending", "skipped"],
    "the job whose video may be renamed under it waits; the other is taken",
  );
});

test("a review asked for by hand of a translation a move holds waits, and the move counts a running one as busy", async () => {
  const { serenity, anchor } = await stoppedSplitMove();
  assert.deepEqual([requestJobReview(serenity.jobId, "flag"), requestJobReview(anchor.jobId, "flag")], [1, 1]);
  const held = (job: { srt_path: string; output_path: string; video_path: string | null }) =>
    folderMoveHoldingAny([job.srt_path, job.output_path, job.video_path]) !== null;

  assert.equal(claimPendingJob(null, held)?.id, anchor.jobId, "the other playlist's review is taken");
  assert.equal(claimPendingJob(null, held), null, "the held one is not");
  assert.equal(getJob(serenity.jobId)?.status, "done");

  // The review of the other playlist's file runs now: a move of that playlist would be refused as busy.
  const refusal = (await planFolderMove(deps, ANCHOR, "Anchor")).refusals.find((r) => r.code === "busy");
  assert.deepEqual(refusal?.code === "busy" && refusal.work.map((work) => work.kind), ["translation"]);
});

test("a move is refused while one of its files waits on the Transcribe page", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  const queued = { ...deps, transcribeInputs: () => [video!.media, path.join(MEDIA, "Films", "Tide.mkv")] };
  const refusal = (await planFolderMove(queued, SERENITY, "Serenity")).refusal;
  assert.deepEqual(refusal, {
    code: "busy",
    work: [{ kind: "transcribe_queue", titles: [name("serenity001", "m4a")], count: 1 }],
  });
  assert.equal((await moveFolder(queued, SERENITY, "Serenity")).kind, "refused");
  assert.ok(fs.existsSync(video!.media));
});

test("Finish move and Finish with what is there are refused while work on the move's files runs", async () => {
  const { serenity } = await stoppedSplitMove();
  fs.rmSync(path.join(LATEST, name("serenity001", "info.json")));
  const token = (await folderMoveReport(deps, SERENITY))!.asFound!.token;
  db.prepare("UPDATE jobs SET status = 'translating' WHERE id = ?").run(serenity.jobId);

  for (const outcome of [
    await finishFolderMove(deps, SERENITY),
    await finishFolderMoveAsFound(deps, SERENITY, token),
  ]) {
    assert.ok(outcome.kind === "refused", outcome.kind);
    assert.equal(outcome.refusal.code, "busy");
  }
  assert.ok(fs.existsSync(serenity.media), "nothing moved under the running translation");

  db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(serenity.jobId);
  assert.equal((await finishFolderMoveAsFound(deps, SERENITY, token)).kind, "moved");
});

test("a list confirmed before the stored paths were rewritten does not run after they were", async () => {
  const { move } = await stoppedSplitMove();
  fs.rmSync(path.join(LATEST, name("serenity001", "info.json")));
  const token = (await folderMoveReport(deps, SERENITY))!.asFound!.token;
  // The same files in the same places, but the move has since got to the other side of its commit.
  db.prepare("UPDATE youtube_folder_moves SET phase = 'committed'").run();
  savePlaylist({ ...findPlaylist(SERENITY)!, folder: move.folder.to });

  const stale = await finishFolderMoveAsFound(deps, SERENITY, token);

  assert.equal(stale.kind, "changed");
  assert.ok(fs.existsSync(path.join(LATEST, name("serenity001", "m4a"))), "nothing was moved");
  assert.ok(stoppedMove(SERENITY));
});

test("putting files back leaves a moved file that has changed since where it is", async (t) => {
  const { serenity } = await stoppedSplitMove(["serenity001", "serenity002"]);
  db.prepare("DELETE FROM youtube_folder_moves").run();
  const link = fs.promises.link;
  const first: { from?: string; to?: string } = {};
  const edited = "edited in the new folder after it moved there";
  // The first file moves. Every other move to the new folder fails, after the moved file was edited where
  // it now is. A file can still be put back.
  fs.promises.link = (async (from: fs.PathLike, to: fs.PathLike) => {
    if (!String(to).startsWith(SERENITY_DIR + path.sep)) return link(from, to);
    if (!first.from) {
      Object.assign(first, { from: String(from), to: String(to) });
      return link(from, to);
    }
    while (fs.existsSync(first.from)) await new Promise((resolve) => setTimeout(resolve, 2));
    fs.writeFileSync(first.to!, edited);
    throw Object.assign(new Error("EIO: i/o error, link"), { code: "EIO" });
  }) as typeof link;
  t.after(() => {
    fs.promises.link = link;
  });

  const outcome = await moveFolder(deps, SERENITY, "Serenity");

  assert.ok(outcome.kind === "failed");
  assert.equal(outcome.failure.state, "pending", "not every file is back, so the move is not called unchanged");
  assert.equal(fs.readFileSync(first.to!, "utf8"), edited, "the edit is where it was made");
  assert.equal(fs.existsSync(first.from!), false, "and was not put back under the old name as the listed file");
  assert.ok(stoppedMove(SERENITY));
  assert.ok(fs.existsSync(serenity.media) || fs.existsSync(path.join(SERENITY_DIR, path.basename(serenity.media))));
});

test("deleting a job does not take a partial translation out of a folder a move holds, so the move still finishes", async () => {
  const { serenity, anchor } = await stoppedSplitMove();
  db.prepare("DELETE FROM youtube_folder_moves").run();
  const partial = `${serenity.translation}.part`;
  const progress = `${serenity.translation}.part.json`;
  for (const file of [partial, progress, `${anchor.translation}.part`]) fs.writeFileSync(file, "partial");
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  assert.ok(
    move.entries.some((entry) => entry.from.endsWith(".fr.srt.part")),
    "the move lists the partial file",
  );
  intent.writeIntent(move);

  db.prepare("DELETE FROM jobs WHERE id IN (?, ?)").run(serenity.jobId, anchor.jobId);
  removeJobPartialOutput(serenity.translation);
  removeJobPartialOutput(anchor.translation);

  assert.deepEqual([fs.existsSync(partial), fs.existsSync(progress)], [true, true], "held by the move");
  assert.equal(fs.existsSync(`${anchor.translation}.part`), false, "the other playlist's is removed as before");
  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "moved");
  assert.ok(fs.existsSync(path.join(SERENITY_DIR, path.basename(partial))));
});
