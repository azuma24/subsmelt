// Breaks the folder move one guard at a time, in a copy of the source, and runs its tests against each
// break. A break the tests do not notice is printed as SURVIVED and makes the exit code 1.
// Usage: node scripts/folder-move-crash/mutants.mjs [--work=<dir for the copy>] [--only=<part of a name>]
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
    "if (!provesUnmoved(standing)) return unresolved();",
    "if (false) return unresolved();",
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
    'return state === "both" && oneFile ? "linked" : state;',
    'return state === "both" ? "linked" : state;',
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
  return { ok: run.status === 0, failed: [...new Set(failed)] };
}

const clean = runTests();
if (!clean.ok) {
  console.error(`The tests fail before any break: ${clean.failed.join("; ")}`);
  process.exit(2);
}
let survived = 0;
for (const [name, file, from, to] of MUTANTS.filter(([name]) => !opt.only || name.includes(opt.only))) {
  const target = path.join(WORK, file);
  const source = fs.readFileSync(path.join(REPO, file), "utf8");
  if (source.split(from).length !== 2) {
    console.error(`NOT APPLIED  ${name}: its text is in ${file} ${source.split(from).length - 1} times`);
    survived++;
    continue;
  }
  fs.writeFileSync(target, source.replace(from, to));
  const { ok, failed } = runTests();
  fs.writeFileSync(target, source);
  if (ok) survived++;
  console.log(
    `${ok ? "SURVIVED" : "killed  "}  ${name}${ok ? "" : `  <- ${failed[0] ?? "a test file that did not load"}`}`,
  );
}
console.log(`${MUTANTS.length - survived} of ${MUTANTS.length} killed`);
process.exit(survived > 0 ? 1 : 0);
