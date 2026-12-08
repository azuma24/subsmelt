// Breaks the folder-move classifier one guard at a time and runs its unit tests against each break.
// A break the tests do not notice is printed as SURVIVED and makes the exit code 1.
// Usage: node scripts/folder-move-crash/mutate-classifier.mjs
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FILE = path.join(REPO, "src/server/youtube/folder-move/classify.ts");
const TEST = "src/server/youtube/folder-move/classify.test.ts";

// [what the break does, the text it replaces, the replacement]
const MUTATIONS = [
  ["size is not compared", "recorded.size === found.size && ", ""],
  ["time is not compared", " && Math.abs(recorded.mtimeMs - found.mtimeMs) <= MTIME_TOLERANCE_MS", ""],
  ["any time counts as the same", "const MTIME_TOLERANCE_MS = 2000;", "const MTIME_TOLERANCE_MS = 1e15;"],
  ["no rounding is allowed for", "<= MTIME_TOLERANCE_MS", "< MTIME_TOLERANCE_MS"],
  ["every file found counts as the move's own", 'return sameFile(entry, found) ? "ours" : "other";', 'return "ours";'],
  [
    "a file found never counts as the move's own",
    'return sameFile(entry, found) ? "ours" : "other";',
    'return "other";',
  ],
  [
    "at neither end reads as moved",
    'absent: "missing", ours: "new", other: "changed" }',
    'absent: "new", ours: "new", other: "changed" }',
  ],
  [
    "at neither end reads as not moved",
    'absent: "missing", ours: "new", other: "changed" }',
    'absent: "old", ours: "new", other: "changed" }',
  ],
  [
    "another file at the new end reads as moved",
    'absent: "missing", ours: "new", other: "changed" }',
    'absent: "missing", ours: "new", other: "new" }',
  ],
  [
    "at both ends reads as moved",
    'ours: { absent: "old", ours: "both", other: "blocked" }',
    'ours: { absent: "old", ours: "new", other: "blocked" }',
  ],
  [
    "at both ends reads as not moved",
    'ours: { absent: "old", ours: "both", other: "blocked" }',
    'ours: { absent: "old", ours: "old", other: "blocked" }',
  ],
  [
    "a blocked file reads as not moved",
    'ours: { absent: "old", ours: "both", other: "blocked" }',
    'ours: { absent: "old", ours: "both", other: "old" }',
  ],
  [
    "another file at the old end reads as not moved",
    'other: { absent: "changed", ours: "new", other: "changed" }',
    'other: { absent: "old", ours: "new", other: "changed" }',
  ],
  [
    "a moved file with its old name retaken reads as in both",
    'other: { absent: "changed", ours: "new", other: "changed" }',
    'other: { absent: "changed", ours: "both", other: "changed" }',
  ],
  [
    "another file at each end reads as moved",
    'other: { absent: "changed", ours: "new", other: "changed" }',
    'other: { absent: "changed", ours: "new", other: "new" }',
  ],
  [
    "both ends are read at the old path",
    "listing.get(pathKey(entry.tree, entry.to))",
    "listing.get(pathKey(entry.tree, entry.from))",
  ],
  [
    "both ends are read at the new path",
    "listing.get(pathKey(entry.tree, entry.from))",
    "listing.get(pathKey(entry.tree, entry.to))",
  ],
  ["the ends are swapped", "return STATES[old][moved];", "return STATES[moved][old];"],
  ["an unprovable file no longer stops the move", "counts.old + counts.new < total", "counts.old + counts.new < 0"],
  ["a partly moved move reads as done", "counts.new === total\n", "counts.new > 0\n"],
  ["a partly moved move reads as not started", ": counts.old === total\n", ": counts.old > 0\n"],
  ["done and not started are swapped", '? "done"', '? "not_started"'],
  [
    "the moved proof accepts any standing",
    "standing is MovedProof => standing.counts.new === standing.total",
    "standing is MovedProof => true",
  ],
  [
    "the moved proof counts files not moved",
    "standing is MovedProof => standing.counts.new === standing.total",
    "standing is MovedProof => standing.counts.old === standing.total",
  ],
  [
    "the moved proof ignores unprovable files",
    "standing is MovedProof => standing.counts.new === standing.total",
    "standing is MovedProof => standing.counts.old === 0",
  ],
  [
    "the back proof accepts any standing",
    "standing is BackProof => standing.counts.old === standing.total",
    "standing is BackProof => true",
  ],
  [
    "the back proof ignores unprovable files",
    "standing is BackProof => standing.counts.old === standing.total",
    "standing is BackProof => standing.counts.new === 0",
  ],
];

const original = fs.readFileSync(FILE, "utf8");
const runTests = () => spawnSync("npx", ["tsx", "--test", TEST], { cwd: REPO, encoding: "utf8" }).status === 0;
let survived = 0;
try {
  if (!runTests()) throw new Error("the classifier's tests fail before any break");
  for (const [name, from, to] of MUTATIONS) {
    if (original.split(from).length !== 2) throw new Error(`"${from}" is not in classify.ts exactly once`);
    fs.writeFileSync(FILE, original.replace(from, to));
    const noticed = !runTests();
    if (!noticed) survived++;
    console.log(`${noticed ? "noticed " : "SURVIVED"}  ${name}`);
  }
} finally {
  fs.writeFileSync(FILE, original);
}
console.log(`\n${MUTATIONS.length} breaks, ${MUTATIONS.length - survived} noticed, ${survived} survived`);
process.exit(survived > 0 ? 1 : 0);
