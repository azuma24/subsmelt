// Proves the crash harness can fail: breaks a copy of the built server one way at a time and runs the
// harness cell that should notice. A break the harness passes is printed as MISSED, and the exit code is 1.
// The same cells run first against the unbroken build, which must pass them.
// Usage: node scripts/folder-move-crash/harness-check.mjs --app=<built app> [--out=<dir>] [--jobs=6]
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const opt = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=")));
const APP = path.resolve(opt.app);
const OUT = path.resolve(opt.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-harness-check-")));
const FIRST_PORT = 3500;

const MOVE = "dist/server/youtube/folder-move";
// [the break, the file it is made in, the text it replaces, the replacement, the run that must notice it]
const BREAKS = [
  [
    "the queue claims a job the move holds",
    "dist/server/queue.js",
    "folderMoveHoldingAny([job.srt_path, job.output_path, job.video_path]) !== null",
    "false",
    { scenario: "writersWhileStopped", mode: "split", kill: "unlink:50" },
  ],
  [
    "the editor and Fix write a file the move holds",
    "dist/server/routes/job-cues.js",
    "const hold = folderMoveHolding(job.output_path);",
    "const hold = null;",
    { scenario: "writersWhileStopped", mode: "split", kill: "unlink:50" },
  ],
  [
    "a note is written for a playlist whose move is stopped",
    "dist/server/youtube/note-export.js",
    "const hold = folderMoveOfPlaylist(video.playlist_id);",
    "const hold = null;",
    { scenario: "writersWhileStopped", mode: "whole", kill: "rename:1" },
  ],
  [
    "Forget this move goes ahead with files in the other folder",
    `${MOVE}/index.js`,
    'if (!provesUnmoved(standing))\n            return "unresolved";',
    'if (false)\n            return "unresolved";',
    { scenario: "changed-old-forget", mode: "split", kill: "unlink:50" },
  ],
  [
    "a folder that cannot be listed reads as a folder that is not there",
    `${MOVE}/disk.js`,
    "if (isAbsent(error))\n            return null;\n        throw unreadable(dir, error);",
    "return null;",
    { scenario: "unreadableFolder", mode: "split", kill: "link:50" },
  ],
  [
    "Forget this move answers without dropping the record",
    `${MOVE}/index.js`,
    '            return "unresolved";\n        clearIntent(playlistId, standing);',
    '            return "unresolved";',
    { scenario: "forgetKilled", mode: "whole", kill: "after_intent" },
  ],
  [
    "a move goes on and commits whatever the disk shows",
    `${MOVE}/index.js`,
    'if (before.standing.status === "stopped") {',
    "if (false) {",
    { scenario: "freshFileAndObstruction", mode: "split", kill: "unlink:50" },
    ["if (!provesMoved(after.standing))", "if (false)"],
  ],
  [
    "Finish with what is there commits with files left at their old path",
    `${MOVE}/index.js`,
    "const failed = await moveForward(move, before, roots, onProgress, MOVABLE_AS_FOUND);",
    "const failed = null;",
    { scenario: "changed-old-asFound", mode: "split", kill: "unlink:50" },
    ["if (!provesSettled(after.standing))", "if (false)"],
  ],
  [
    "Finish with what is there leaves a changed file behind",
    `${MOVE}/index.js`,
    'const MOVABLE_AS_FOUND = ["old", "linked", "changed_old", "changed_linked"];',
    'const MOVABLE_AS_FOUND = ["old", "linked", "changed_linked"];',
    { scenario: "changed-old-asFound", mode: "whole", kill: "after_intent" },
  ],
  [
    "a file under both names reads as two copies",
    `${MOVE}/classify.js`,
    'return state === "both" ? "linked" : state === "conflict" ? "changed_linked" : state;',
    "return state;",
    { scenario: "untouched", mode: "split", kill: "link:50" },
  ],
  [
    "a changed file under both names reads as two files",
    `${MOVE}/classify.js`,
    'state === "conflict" ? "changed_linked" : state;',
    'state === "conflict" ? "conflict" : state;',
    { scenario: "asFoundKilled-link1", mode: "whole", kill: "after_intent" },
  ],
  [
    "emptying the old folder removes what is left in it",
    `${MOVE}/disk.js`,
    "await fs.promises.rmdir(dir).catch(() => undefined);",
    "await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);",
    { scenario: "oldRecreatedWithStray", mode: "whole", kill: "rename:1" },
  ],
  [
    "every start writes a new reason for a stopped move",
    `${MOVE}/intent.js`,
    "stopped.run(cause, playlistId);",
    "stopped.run(cause + ' (' + Date.now() + ')', playlistId);",
    { scenario: "freshFileAndObstruction", mode: "split", kill: "unlink:50" },
  ],
  [
    "the start's dating pass changes the times of a stopped move's files",
    "dist/server/youtube/media-dates.js",
    "if (folderMoveHolding(file))\n            return true;",
    "if (false)\n            return true;",
    { scenario: "datingWhileStopped", mode: "whole", kill: "after_intent" },
  ],
  [
    "a second playlist may not move while another is stuck",
    `${MOVE}/plan.js`,
    "const reserved = reservedBy(move.playlistId, [move.folder.from, move.folder.to]);",
    "const reserved = pendingMoves()[0]?.playlistId ?? null;",
    { scenario: "twoPlaylistsOneStuck", mode: "split", kill: "unlink:50" },
  ],
];

function brokenCopy(index, [name, file, from, to, , also]) {
  const dir = path.join(OUT, `app-${index}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(APP, dir, { recursive: true, verbatimSymlinks: true });
  for (const [target, text, replacement] of [[file, from, to], ...(also ? [[file, ...also]] : [])]) {
    const source = fs.readFileSync(path.join(dir, target), "utf8");
    if (source.split(text).length !== 2) throw new Error(`${name}: "${text}" is not in ${target} exactly once`);
    fs.writeFileSync(path.join(dir, target), source.replace(text, replacement));
  }
  return dir;
}

async function runCell(app, cell, slot, name) {
  const args = [
    path.join(HERE, "run.mjs"),
    `--app=${app}`,
    `--root=${path.join(OUT, "runs", name)}`,
    `--port=${FIRST_PORT + slot}`,
  ];
  for (const [key, value] of Object.entries(cell)) args.push(`--${key}=${value}`);
  return promisify(execFile)(process.execPath, args, { maxBuffer: 1 << 26 }).then(
    ({ stdout }) => JSON.parse(stdout.trim().split("\n").at(-1)),
    (error) => ({ problems: [`the run failed: ${String(error.stderr || error.message).slice(-300)}`] }),
  );
}

async function inLanes(items, jobs, work) {
  let next = 0;
  const lane = async (slot) => {
    while (next < items.length) await work(items[next++], slot);
  };
  await Promise.all(Array.from({ length: jobs }, (_, slot) => lane(slot)));
}

const jobs = Number(opt.jobs ?? 6);
const cells = [...new Map(BREAKS.map((b) => [JSON.stringify(b[4]), b[4]])).values()];
// Every break is made before any run starts, so a text the build no longer has stops the check with nothing running.
const copies = BREAKS.map((br, index) => brokenCopy(index, br));
const control = [];
await inLanes(cells, jobs, async (cell, slot) => {
  const result = await runCell(APP, cell, slot, `control-${Object.values(cell).join("-").replace(/:/g, "")}`);
  control.push({ cell, problems: result.problems });
});
const outcomes = [];
await inLanes([...BREAKS.entries()], jobs, async ([index, br], slot) => {
  const result = await runCell(copies[index], br[4], slot, `break-${index}`);
  outcomes.push({ name: br[0], cell: br[4], problems: result.problems });
});

let bad = 0;
for (const { cell, problems } of control) {
  if (problems.length > 0) bad++;
  console.log(
    `${problems.length === 0 ? "control ok" : "CONTROL FAILS"}  ${JSON.stringify(cell)}  ${problems.join("; ")}`,
  );
}
for (const { name, cell, problems } of outcomes.sort((a, b) => a.name.localeCompare(b.name))) {
  if (problems.length === 0) bad++;
  console.log(
    `${problems.length > 0 ? "caught" : "MISSED"}  ${name}  [${Object.values(cell).join(" ")}]  ${problems[0] ?? ""}`,
  );
}
console.log(
  `\n${BREAKS.length} breaks, ${outcomes.filter((o) => o.problems.length > 0).length} caught; ${control.length} control runs, ${control.filter((c) => c.problems.length === 0).length} clean`,
);
process.exit(bad > 0 ? 1 : 0);
