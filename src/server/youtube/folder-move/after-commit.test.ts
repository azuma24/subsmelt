import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ANCHOR,
  config,
  deps,
  follow,
  intent,
  MEDIA,
  SERENITY,
  store,
  tmp,
  videoRow,
  type Seeded,
} from "./folder-move.fixtures.js";

const { findPlaylist } = await import("../playlists.js");
const { VideoMarks, noSpeechVideos, transcriptionHistory, unfinishedVideos } = await import(
  "../../transcription-history.js"
);
const { folderMoveHolding } = await import("../../folder-move-lock.js");
const { provesMoved } = await import("./classify.js");
const { finishFolderMove, forgetFolderMove, moveFolder, resumeFolderMoves, stoppedMove } = await import("./index.js");
const { buildMove, rootsOf } = await import("./plan.js");
const { rewriteRecords } = await import("./records.js");
const { moveForward, viewOf } = await import("./steps.js");

const LATEST = path.join(MEDIA, "YouTube", "Latest");
const SERENITY_DIR = path.join(MEDIA, "YouTube", "Serenity");
const CONFIG = path.join(tmp, "config");
const DATA = path.join(tmp, "data");
const HISTORY = path.join(DATA, "transcription-history.json");
const SILENT = path.join(DATA, "transcription-no-speech.json");
const roots = rootsOf(store);
const moved = (file: string) => path.join(SERENITY_DIR, path.basename(file));

/** Makes every save of a file in the folder fail, as a full disk does, until the returned function is called. */
function diskFull(dir: string): () => void {
  const real = { openSync: fs.openSync, writeFileSync: fs.writeFileSync };
  const full = (file: unknown) => typeof file === "string" && file.startsWith(dir + path.sep);
  const refuse = (file: unknown) =>
    Object.assign(new Error(`ENOSPC: no space left on device, open '${String(file)}'`), { code: "ENOSPC" });
  fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
    if (full(file)) throw refuse(file);
    return Reflect.apply(real.openSync, fs, [file, ...rest]);
  }) as typeof fs.openSync;
  fs.writeFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (full(file)) throw refuse(file);
    return Reflect.apply(real.writeFileSync, fs, [file, ...rest]);
  }) as typeof fs.writeFileSync;
  return () => Object.assign(fs, real);
}

const scopes = () =>
  (JSON.parse(config.getSetting("correction_rule_sets") || "[]") as { paths: string[] }[]).flatMap((set) => set.paths);
const setScope = (folder: string | null) =>
  config.setSetting(
    "correction_rule_sets",
    JSON.stringify(
      folder ? [{ id: "a", name: "a", enabled: true, paths: [folder], rules: [{ find: "x", replace: "y" }] }] : [],
    ),
  );

function transcribed(video: Seeded): string {
  const attempt = transcriptionHistory.startAttempt({
    inputPath: video.media,
    outputPath: video.transcript,
    model: "small",
    language: "en",
    outputFormat: "srt",
    postAction: "transcribe_only",
  });
  transcriptionHistory.finishAttempt(attempt.id, { status: "succeeded" });
  return attempt.id;
}
const attemptPaths = (id: string) => {
  const entry = transcriptionHistory.get(id);
  return [entry?.inputPath, entry?.outputPath];
};
const savedHistory = () => JSON.parse(fs.readFileSync(HISTORY, "utf8")) as { id: string; inputPath: string }[];
const savedSilent = () => Object.keys(JSON.parse(fs.readFileSync(SILENT, "utf8")) as Record<string, number>);

/** A move of Latest to Serenity killed after its stored paths were rewritten and before anything else was. */
async function killedAfterCommit() {
  const { move } = await buildMove(deps, findPlaylist(SERENITY)!, "Serenity");
  assert.ok(move);
  intent.writeIntent(move);
  assert.equal(await moveForward(move, await viewOf(move, roots), roots, () => undefined), null);
  const after = await viewOf(move, roots);
  assert.ok(provesMoved(after.standing));
  rewriteRecords(store, move, roots, after.standing, after.leftAtOld, "2026-12-09T10:00:00.000Z");
  return move;
}

test("a move whose correction rules' folders cannot be saved is not called moved, and Finish move saves them", async (t) => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  setScope("YouTube/Latest");
  t.after(() => setScope(null));
  const allow = diskFull(CONFIG);
  t.after(allow);

  const outcome = await moveFolder(deps, SERENITY, "Serenity");

  assert.ok(outcome.kind === "failed", outcome.kind);
  assert.deepEqual([outcome.failure.state, outcome.failure.path], ["pending", "YouTube/Serenity"]);
  assert.ok(outcome.failure.cause.code === "unsaved" && /ENOSPC/.test(outcome.failure.cause.system));
  assert.deepEqual(scopes(), ["YouTube/Latest"]);
  assert.equal(intent.pendingMove(SERENITY)?.phase, "committed", "the record stays where the move got to");
  assert.ok(folderMoveHolding(moved(video!.media)), "and its files stay held");
  assert.equal(videoRow("serenity001").media_path, "YouTube/Serenity/Talk serenity001 [serenity001].m4a");
  assert.ok(fs.existsSync(moved(video!.media)), "the stored paths name files that are there");

  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "failed", "still not saved, still not moved");
  allow();
  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "moved");
  assert.deepEqual([scopes(), stoppedMove(SERENITY)], [["YouTube/Serenity"], null]);
});

test("the transcription history and the lists of videos scans skip follow a moved folder, and no other entry changes", async () => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  const [other] = follow(ANCHOR, "Latest", ["anchor00001"]);
  const [own, others] = [transcribed(video!), transcribed(other!)];
  noSpeechVideos.mark(video!.media);
  noSpeechVideos.mark(other!.media);
  unfinishedVideos.mark(video!.media);

  assert.equal((await moveFolder(deps, SERENITY, "Serenity")).kind, "moved");

  assert.deepEqual(attemptPaths(own), [moved(video!.media), moved(video!.transcript)]);
  assert.deepEqual(attemptPaths(others), [other!.media, other!.transcript]);
  assert.equal(
    savedHistory().find((entry) => entry.id === own)?.inputPath,
    moved(video!.media),
    "saved, not only held",
  );
  assert.deepEqual(
    [noSpeechVideos.has(moved(video!.media)), noSpeechVideos.has(video!.media), noSpeechVideos.has(other!.media)],
    [true, false, true],
    "the moved video is still known as silent, by the time it kept",
  );
  assert.deepEqual([unfinishedVideos.has(moved(video!.media)), unfinishedVideos.has(video!.media)], [true, false]);
  assert.deepEqual(savedSilent().sort(), [other!.media, moved(video!.media)].sort());
});

test("a move whose history cannot be saved is not called moved, and Finish move saves it", async (t) => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  const own = transcribed(video!);
  noSpeechVideos.mark(video!.media);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const allow = diskFull(DATA);
  t.after(allow);

  const outcome = await moveFolder(deps, SERENITY, "Serenity");

  assert.ok(outcome.kind === "failed" && outcome.failure.cause.code === "unsaved", outcome.kind);
  assert.equal(savedHistory().find((entry) => entry.id === own)?.inputPath, video!.media, "the file on disk is behind");
  assert.equal(intent.pendingMove(SERENITY)?.phase, "committed");

  allow();
  assert.equal((await finishFolderMove(deps, SERENITY)).kind, "moved");
  assert.equal(savedHistory().find((entry) => entry.id === own)?.inputPath, moved(video!.media));
  assert.deepEqual([savedSilent().includes(moved(video!.media)), savedSilent().includes(video!.media)], [true, false]);
  assert.equal(stoppedMove(SERENITY), null);
});

test("a list of silent videos that could not be read is not carried as an empty one", () => {
  const unreadable = path.join(tmp, "a-folder-where-the-list-should-be");
  fs.mkdirSync(unreadable, { recursive: true });
  assert.throws(() => new VideoMarks(unreadable).movePaths(() => null), /EISDIR/);
  assert.equal(
    new VideoMarks(path.join(tmp, "no-list-yet.json")).movePaths(() => null),
    0,
  );
});

test("a move killed after its stored paths were rewritten carries the history and the rules' folders at the next start", async (t) => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  const own = transcribed(video!);
  noSpeechVideos.mark(video!.media);
  setScope("YouTube/Latest");
  t.after(() => setScope(null));
  await killedAfterCommit();
  assert.deepEqual(attemptPaths(own), [video!.media, video!.transcript], "killed before the history was carried");

  assert.equal((await resumeFolderMoves(deps))[0]?.kind, "moved");

  assert.deepEqual(attemptPaths(own), [moved(video!.media), moved(video!.transcript)]);
  assert.ok(noSpeechVideos.has(moved(video!.media)));
  assert.deepEqual(scopes(), ["YouTube/Serenity"]);
  assert.equal((await resumeFolderMoves(deps)).length, 0, "a second start has nothing to do");
});

test("after its stored paths were rewritten, a move whose rename fails keeps every file where it is", async (t) => {
  const [first, second] = follow(SERENITY, "Latest", ["serenity001", "serenity002"]);
  follow(ANCHOR, "Latest", ["anchor00001"]);
  await killedAfterCommit();
  // One file is back at its old path, as a sync tool would put it, and the disk refuses to move it.
  fs.renameSync(moved(second!.media), second!.media);
  const link = fs.promises.link;
  // Only that file fails, and only on its way to the new folder: a file could still be put back.
  fs.promises.link = (async (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from) === second!.media) throw Object.assign(new Error("EIO: i/o error, link"), { code: "EIO" });
    return link(from, to);
  }) as typeof link;
  t.after(() => {
    fs.promises.link = link;
  });

  const [outcome] = await resumeFolderMoves(deps);

  assert.ok(outcome?.kind === "failed");
  assert.deepEqual([outcome.failure.state, outcome.failure.cause.code], ["pending", "system"]);
  assert.ok(fs.existsSync(moved(first!.media)), "no file was put back under a path the records no longer name");
  assert.equal(fs.readdirSync(LATEST).filter((name) => name.includes("[serenity0")).length, 1);
  assert.equal(videoRow("serenity001").media_path, "YouTube/Serenity/Talk serenity001 [serenity001].m4a");
  assert.equal(intent.pendingMove(SERENITY)?.phase, "committed");
});

test("Forget this move does not end a move whose history cannot be saved", async (t) => {
  const [video] = follow(SERENITY, "Latest", ["serenity001"]);
  transcribed(video!);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await killedAfterCommit();
  const allow = diskFull(DATA);
  t.after(allow);

  const outcome = await forgetFolderMove(deps, SERENITY);

  assert.ok(outcome.kind === "failed" && outcome.failure.cause.code === "unsaved", outcome.kind);
  assert.ok(stoppedMove(SERENITY));
  allow();
  assert.equal((await forgetFolderMove(deps, SERENITY)).kind, "forgotten");
});
