// Breaks the folder move one guard at a time, in a copy of the source, and runs its tests against each
// break. A break the tests do not notice is printed as SURVIVED and makes the exit code 1.
// Usage: node scripts/folder-move-crash/mutants.mjs [--work=<dir for the copy>] [--only=<part of a name>]
//          [--shard=<i>/<n>]   runs every n-th break, starting at the i-th, so n runs with work folders of
//                              their own cover all of them side by side
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const opt = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=")));
const WORK = path.resolve(opt.work ?? fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-mutants-")));

const MOVE = "src/server/youtube/folder-move";
const TESTS = [
  `${MOVE}/*.test.ts`,
  "src/server/routes/youtube-folder-finish.test.ts",
  "src/server/routes/youtube-playlists.test.ts",
  "src/server/routes/job-quality.test.ts",
  "src/server/youtube/worker.test.ts",
  "src/server/youtube/worker-subtitles.test.ts",
  "src/server/folder-move-lock.test.ts",
];

// [name, file, the text it replaces, the replacement]
const MUTANTS = [
  [
    "the reading after the renames is not asked for proof",
    `${MOVE}/index.ts`,
    "if (!provesMoved(after.standing)) return stop(move, unproven(move, after.standing));",
    "if (false) return stop(move, unproven(move, after.standing));",
  ],
  [
    "the queue claims jobs a move holds",
    "src/server/queue.ts",
    "claimPendingJob(filter, heldByFolderMove)",
    "claimPendingJob(filter)",
  ],
  [
    "a scan a move overlapped is not walked again",
    "src/server/scanner.ts",
    "    if (!folderMoveRunning() && moves === folderMoveCount()) return walk.commit();",
    "    return walk.commit();",
  ],
  [
    "a move does not wait for work that is changing a file",
    `${MOVE}/index.ts`,
    "    await untilFilesSettle();\n    return await work(onProgress);",
    "    return await work(onProgress);",
  ],
  [
    "a new follow may take a folder an unfinished move uses",
    "src/server/routes/youtube.ts",
    "const reserved = folderReservedBy(moveDeps, fields.value.folder);",
    "const reserved = null as ReturnType<typeof folderReservedBy>;",
  ],
  [
    "a playlist with an unfinished move may start another",
    `${MOVE}/plan.ts`,
    "const pending = pendingMove(move.playlistId)?.playlistId ?? running;",
    "const pending = running;",
  ],
  [
    "another playlist may move into a folder an unfinished move uses",
    `${MOVE}/plan.ts`,
    'if (reserved) refusals.push({ code: "folder_reserved", playlist: followRefOf(store, reserved) });',
    "",
  ],
  [
    "a file is renamed onto whatever is there",
    `${MOVE}/disk.ts`,
    "    await fs.promises.link(from, to);\n",
    "    await fs.promises.rename(from, to);\n    return;\n",
  ],
  [
    "a file at a moved file's old name does not stop the move",
    `${MOVE}/classify.ts`,
    'other: { free: "changed_old", ours: "shadowed", other: "conflict" }',
    'other: { free: "changed_old", ours: "new", other: "conflict" }',
  ],
  [
    "a folder or a link at a path reads as a free path",
    `${MOVE}/disk.ts`,
    "if (!entry.isFile()) return OBSTACLE;",
    "if (!entry.isFile()) return null;",
  ],
  [
    "Finish with what is there runs on any reading of the disk",
    `${MOVE}/index.ts`,
    "if (token !== tokenOf(intent.phase, before.standing))",
    "if (false)",
  ],
  [
    "Finish with what is there runs while two files hold one name",
    `${MOVE}/index.ts`,
    "if (COMPETING.some((state) => before.standing.counts[state] > 0))",
    "if (false)",
  ],
  [
    "Finish with what is there is not asked for its proof",
    `${MOVE}/index.ts`,
    "if (!provesSettled(after.standing)) return stop(move, unproven(move, after.standing));",
    "if (false) return stop(move, unproven(move, after.standing));",
  ],
  [
    "Forget this move goes ahead with files in the other folder",
    `${MOVE}/index.ts`,
    'if (!provesUnmoved(standing)) return "unresolved";',
    'if (false) return "unresolved";',
  ],
  ["a record's file names are not checked", `${MOVE}/intent.ts`, "if (!staysInside(name)) return", "if (false) return"],
  ["a record's folders are not checked", `${MOVE}/intent.ts`, "if (outside !== undefined) return", "if (false) return"],
  ["a record of any version is read", `${MOVE}/intent.ts`, "if (version !== RECORD_VERSION)", "if (false)"],
  ["a subtitle of a held file is written", "src/server/translator/cue-edits.ts", "  assertNotHeld(outputPath);\n", ""],
  [
    "the editor and Fix do not ask about a move",
    "src/server/routes/job-cues.ts",
    "const hold = folderMoveHolding(job.output_path);",
    "const hold = null as ReturnType<typeof folderMoveHolding>;",
  ],
  [
    "a note is written during a move",
    "src/server/youtube/note-export.ts",
    "const hold = folderMoveOfPlaylist(video.playlist_id);",
    "const hold = null as ReturnType<typeof folderMoveOfPlaylist>;",
  ],
  [
    "a link among the files is moved like a file",
    `${MOVE}/plan.ts`,
    "if (found === OBSTACLE) links.push(",
    "if (false) links.push(",
  ],
  ["emptied folders are removed outside the root", `${MOVE}/disk.ts`, "  if (!within(root, dir)) return;\n", ""],
  [
    "a list of moves starts on an empty download folder",
    `${MOVE}/batch.ts`,
    "if (refusal) return { refusal, moves: notRun(proposed), finished: false };",
    "",
  ],
  [
    "a list of moves goes on after one that did not finish",
    `${MOVE}/batch.ts`,
    'if (entry.state !== "moved")',
    "if (false)",
  ],
  ["size is not compared", `${MOVE}/classify.ts`, "recorded.size === found.size && ", ""],
  [
    "time is not compared",
    `${MOVE}/classify.ts`,
    " && Math.abs(recorded.mtimeMs - found.mtimeMs) <= MTIME_TOLERANCE_MS",
    "",
  ],
  [
    "two files that look alike read as one file under two names",
    `${MOVE}/classify.ts`,
    "if (!oneFile) return state;",
    "if (false) return state;",
  ],
  [
    "a folder that cannot be listed reads as a folder that is not there",
    `${MOVE}/disk.ts`,
    "    if (isAbsent(error)) return null;\n    throw unreadable(dir, error);",
    "    return null;",
  ],
  [
    "a file that cannot be read reads as a file that is not there",
    `${MOVE}/disk.ts`,
    "    if (isAbsent(error)) return null;\n    throw unreadable(file, error);",
    "    return null;",
  ],
  [
    "a list of moves starts on a download folder that cannot be read",
    `${MOVE}/plan.ts`,
    'return { code: "unreadable", path: error.path, system: error.system };',
    "return null;",
  ],
  [
    "a move whose last saves failed is called moved",
    `${MOVE}/index.ts`,
    'return unsaved ? stop(move, unsaved) : { kind: "moved", plan: planOf(move) };',
    'return { kind: "moved", plan: planOf(move) };',
  ],
  [
    "a move whose last saves failed drops its record",
    `${MOVE}/index.ts`,
    'return { path: move.media.to, cause: { code: "unsaved", system: errorMessage(error) } };',
    'logger.error("youtube", errorMessage(error));',
  ],
  [
    "the transcription history keeps the old paths",
    `${MOVE}/index.ts`,
    "    await transcriptionHistory.movePaths(moved);\n",
    "",
  ],
  ["the list of silent videos keeps the old paths", `${MOVE}/index.ts`, "    noSpeechVideos.movePaths(moved);\n", ""],
  [
    "a link where a folder is expected reads as no folder",
    `${MOVE}/disk.ts`,
    '      if (entry?.isSymbolicLink()) throw new DiskFault("link", dir);\n',
    "",
  ],
  [
    "a folder is made without a look for links on the way",
    `${MOVE}/disk.ts`,
    "  await assertNoLink(root, dir);\n  mkdirShared(dir);\n  await assertNoLink(root, dir);",
    "  mkdirShared(dir);",
  ],
  [
    "a folder is made with whatever permissions the process leaves",
    `${MOVE}/disk.ts`,
    "  mkdirShared(dir);\n  await assertNoLink(root, dir);",
    "  fs.mkdirSync(dir, { recursive: true });\n  await assertNoLink(root, dir);",
  ],
  [
    "a record may name folders that are not its playlist's own",
    `${MOVE}/intent.ts`,
    "if (foreign !== null) return",
    "if (false) return",
  ],
  [
    "Forget of a record that cannot be read looks only at the files the rows name",
    `${MOVE}/forget.ts`,
    "survey.looked && survey.gone.length === 0 && survey.stranded.length === 0;",
    "survey.gone.length === 0;",
  ],
  [
    "on a disk without links the new path is not read before the rename",
    `${MOVE}/disk.ts`,
    "    if (await lstatOrAbsent(to)) throw new PathTaken(to);\n",
    "",
  ],
  [
    "a failed rename after the stored paths were rewritten puts files back",
    `${MOVE}/index.ts`,
    'if (failed) return phase === "committed" ? stop(move, failed) : giveUp(deps, move, failed);',
    "if (failed) return giveUp(deps, move, failed);",
  ],
  [
    "the subtitle step runs for a playlist a move holds",
    "src/server/youtube/worker.ts",
    "      .filter((v) => !folderMoveOfPlaylist(v.playlist_id))\n",
    "",
  ],
  [
    "the queue's hold does not look at a job's video",
    "src/server/queue.ts",
    "folderMoveHoldingAny([job.srt_path, job.output_path, job.video_path]) !== null",
    "folderMoveHoldingAny([job.srt_path, job.output_path]) !== null",
  ],
  [
    "an old name is taken away without a check that both names are one file",
    `${MOVE}/disk.ts`,
    "  if (!(await sameFileTwice(drop, keep))) throw new NotOneFile();\n",
    "",
  ],
  [
    "two files are told apart by numbers a JavaScript number cannot hold",
    `${MOVE}/disk.ts`,
    "    fs.promises.lstat(one, { bigint: true }),\n    fs.promises.lstat(other, { bigint: true }),",
    "    fs.promises.lstat(one),\n    fs.promises.lstat(other),",
  ],
  [
    "the busy check does not look at the Transcribe page's queue",
    `${MOVE}/plan.ts`,
    'for (const input of deps.transcribeInputs?.() ?? []) if (media(input)) add("transcribe_queue", path.basename(input));',
    "",
  ],
  [
    "the token of a confirmed list leaves out how far the move got",
    `${MOVE}/report.ts`,
    "[phase, ...standing.states]",
    "[...standing.states]",
  ],
  [
    "putting files back also takes a file that changed in the new folder",
    `${MOVE}/steps.ts`,
    '["new", "linked"], "back")',
    '["new", "linked", "changed_new"], "back")',
  ],
  [
    "Finish move does not ask whether work on the files runs",
    `${MOVE}/index.ts`,
    'return busy ? { kind: "refused", refusal: busy } : intent;',
    "return intent;",
  ],
  [
    "a writer is not told of a move that only its record names",
    "src/server/folder-move-lock.ts",
    "  return recordedHolds().find((hold) => hold.covers(file)) ?? null;",
    "  return null;",
  ],
  [
    "a job's partial translation is removed from a folder a move holds",
    "src/server/job-output.ts",
    "  if (folderMoveHolding(outputPath)) return;\n",
    "",
  ],
];

for (const entry of ["src", "package.json", "tsconfig.json", "tsconfig.server.json"])
  fs.cpSync(path.join(REPO, entry), path.join(WORK, entry), { recursive: true });
if (!fs.existsSync(path.join(WORK, "node_modules")))
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(WORK, "node_modules"));

function runTests() {
  const run = spawnSync("npx", ["tsx", "--test", "--test-timeout=30000", ...TESTS], {
    cwd: WORK,
    encoding: "utf8",
    shell: true,
    timeout: 300_000,
  });
  const failed = [...`${run.stdout}${run.stderr}`.matchAll(/^✖ (.+?) \([\d.]+ms\)$/gm)].map((match) => match[1]);
  // A run that ran out of time noticed nothing: it must not count as a break the tests caught.
  const timedOut = run.error !== undefined || run.signal !== null || /test timed out after/.test(run.stdout);
  return { ok: run.status === 0, timedOut, failed: [...new Set(failed)] };
}

const clean = runTests();
if (!clean.ok) {
  console.error(`The tests fail before any break: ${clean.failed.join("; ")}`);
  process.exit(2);
}
const [shard, shards] = (opt.shard ?? "1/1").split("/").map(Number);
const chosen = MUTANTS.filter(([name]) => !opt.only || name.includes(opt.only)).filter(
  (_, index) => index % shards === shard - 1,
);
let survived = 0;
for (const [name, file, from, to] of chosen) {
  const target = path.join(WORK, file);
  const source = fs.readFileSync(path.join(REPO, file), "utf8");
  if (source.split(from).length !== 2) {
    console.error(`NOT APPLIED  ${name}: its text is in ${file} ${source.split(from).length - 1} times`);
    survived++;
    continue;
  }
  fs.writeFileSync(target, source.replace(from, to));
  const { ok, timedOut, failed } = runTests();
  fs.writeFileSync(target, source);
  if (ok || timedOut) survived++;
  console.log(
    timedOut
      ? `TIMED OUT  ${name}`
      : `${ok ? "SURVIVED" : "killed  "}  ${name}${ok ? "" : `  <- ${failed[0] ?? "a test file that did not load"}`}`,
  );
}
console.log(`${chosen.length - survived} of ${chosen.length} killed`);
process.exit(survived > 0 ? 1 : 0);
