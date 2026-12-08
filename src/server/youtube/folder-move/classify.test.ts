import { test } from "node:test";
import assert from "node:assert/strict";
import {
  entryState,
  provesBack,
  provesMoved,
  provesSettled,
  provesUnmoved,
  sameFile,
  standingOf,
  type EntryState,
} from "./classify.js";
import { OBSTACLE, pathKey, type Found, type ManifestEntry, type Occupant } from "./manifest.js";

/** What a test puts at a path: a file by its size and time, or an obstacle. Each path holds a file of its own. */
type Put = Found | typeof OBSTACLE;

const OURS: Found = { size: 1200, mtimeMs: 1_780_000_000_000 };
const OTHER_SIZE: Found = { size: 1201, mtimeMs: OURS.mtimeMs };
const OTHER_TIME: Found = { size: OURS.size, mtimeMs: OURS.mtimeMs + 60_000 };

const entry = (name: string): ManifestEntry => ({
  tree: "media",
  from: `YouTube/Latest/${name}`,
  to: `YouTube/Serenity/${name}`,
  ...OURS,
});
const TALK = entry("Tide talk [serenity001].m4a");

type End = Put | null;
const listing = (files: readonly [ManifestEntry, End, End][]) => {
  const found = new Map<string, Occupant>();
  const put = (key: string, what: End) => {
    if (what) found.set(key, what === OBSTACLE ? OBSTACLE : { ...what, id: key });
  };
  for (const [file, old, moved] of files) {
    put(pathKey(file.tree, file.from), old);
    put(pathKey(file.tree, file.to), moved);
  }
  return found;
};
const stateOf = (old: End, moved: End) => entryState(TALK, listing([[TALK, old, moved]]));

test("a file is classified by which end holds it, and only the recorded file counts as the move's own", () => {
  const cases: [string, End, End, EntryState][] = [
    ["at the old end only", OURS, null, "old"],
    ["at the new end only", null, OURS, "new"],
    ["at both ends", OURS, OURS, "both"],
    ["at neither end", null, null, "missing"],
    ["not moved, another file of its name where it goes", OURS, OTHER_SIZE, "blocked"],
    ["moved, another file took its old name", OTHER_SIZE, OURS, "shadowed"],
    ["only another file of its name at the old end", OTHER_SIZE, null, "changed_old"],
    ["only another file of its name at the new end", null, OTHER_SIZE, "changed_new"],
    ["another file of its name at each end", OTHER_SIZE, OTHER_TIME, "conflict"],
    ["not moved, a folder or a link where it goes", OURS, OBSTACLE, "blocked"],
    ["moved, a folder or a link at its old name", OBSTACLE, OURS, "shadowed"],
    ["only a folder or a link of its name", OBSTACLE, null, "changed_old"],
  ];
  for (const [name, old, moved, expected] of cases) assert.equal(stateOf(old, moved), expected, name);
});

test("a file of the same size is another file once its time differs by more than a disk's rounding", () => {
  assert.equal(sameFile(OURS, { ...OURS, mtimeMs: OURS.mtimeMs + 2000 }), true);
  assert.equal(sameFile(OURS, { ...OURS, mtimeMs: OURS.mtimeMs - 2000 }), true);
  assert.equal(sameFile(OURS, { ...OURS, mtimeMs: OURS.mtimeMs + 2001 }), false);
  assert.equal(sameFile(OURS, OTHER_SIZE), false);
  assert.equal(stateOf(OTHER_TIME, null), "changed_old");
  assert.equal(stateOf(null, OTHER_TIME), "changed_new");
});

test("a file in another tree at the same relative path is not this entry's file", () => {
  const found = new Map([[pathKey("notes", TALK.to), { ...OURS, id: "n" }]]);
  assert.equal(entryState(TALK, found), "missing");
});

const A = entry("a [serenity001].m4a");
const B = entry("b [serenity002].m4a");
const C = entry("c [serenity003].m4a");

test("a move is done only when every file is at its new path alone, and not started only when every one is at its old", () => {
  const all = [A, B, C];
  const standing = (ends: [End, End][]) => standingOf(all, listing(all.map((file, i) => [file, ...ends[i]!])));

  const done = standing([
    [null, OURS],
    [null, OURS],
    [null, OURS],
  ]);
  assert.deepEqual([done.status, provesMoved(done), provesBack(done)], ["done", true, false]);

  const untouched = standing([
    [OURS, null],
    [OURS, null],
    [OURS, null],
  ]);
  assert.deepEqual([untouched.status, provesMoved(untouched), provesBack(untouched)], ["not_started", false, true]);

  const partial = standing([
    [null, OURS],
    [OURS, null],
    [OURS, null],
  ]);
  assert.deepEqual([partial.status, provesMoved(partial), provesBack(partial)], ["partial", false, false]);
  assert.deepEqual(partial.states, ["new", "old", "old"]);
  assert.deepEqual([partial.counts.old, partial.counts.new], [2, 1]);
});

test("one file that is not provably at exactly one end stops the move, whatever the others show", () => {
  const all = [A, B, C];
  const unprovable: [string, End, End][] = [
    ["missing", null, null],
    ["both", OURS, OURS],
    ["blocked", OURS, OTHER_SIZE],
    ["shadowed", OTHER_SIZE, OURS],
    ["changed_old", OTHER_SIZE, null],
    ["changed_new", null, OTHER_SIZE],
    ["conflict", OTHER_SIZE, OTHER_TIME],
  ];
  for (const [state, old, moved] of unprovable) {
    for (const rest of [
      [null, OURS],
      [OURS, null],
    ] as [End, End][]) {
      const standing = standingOf(
        all,
        listing([
          [A, ...rest],
          [B, old, moved],
          [C, ...rest],
        ]),
      );
      assert.equal(standing.status, "stopped", state);
      assert.equal(standing.counts[state as EntryState], 1, state);
      assert.deepEqual([provesMoved(standing), provesBack(standing)], [false, false], state);
    }
  }
});

test("files the manifest does not list change nothing: another follow's files, a stray file, a new download", () => {
  const found = listing([
    [A, null, OURS],
    [B, null, OURS],
  ]);
  found.set(pathKey("media", "YouTube/Serenity/Other talk [anchor00001].m4a"), { ...OURS, id: "x" });
  found.set(pathKey("media", "YouTube/Latest/stray.txt"), { ...OTHER_SIZE, id: "y" });
  found.set(pathKey("media", "YouTube/Latest/New talk [serenity900].m4a"), { ...OURS, id: "z" });
  const standing = standingOf([A, B], found);
  assert.deepEqual([standing.status, standing.total, standing.counts.new], ["done", 2, 2]);

  // The new folder holding only another follow's files is no sign that this move's files arrived.
  const others = new Map([[pathKey("media", "YouTube/Serenity/Other talk [anchor00001].m4a"), { ...OURS, id: "x" }]]);
  const lost = standingOf([A, B], others);
  assert.deepEqual([lost.status, lost.counts.missing, provesMoved(lost)], ["stopped", 2, false]);
});

test("a move that lists no file has nothing to prove", () => {
  const standing = standingOf([], new Map());
  assert.deepEqual([standing.status, provesMoved(standing), provesBack(standing)], ["done", true, true]);
});

test("finishing with what is there needs every old path free, and forgetting an unrewritten move every new path free", () => {
  const all = [A, B, C];
  const standing = (ends: [End, End][]) => standingOf(all, listing(all.map((file, i) => [file, ...ends[i]!])));

  const settled = standing([
    [null, OURS],
    [null, OTHER_SIZE],
    [null, null],
  ]);
  assert.deepEqual(settled.states, ["new", "changed_new", "missing"]);
  assert.deepEqual([provesSettled(settled), provesMoved(settled), provesUnmoved(settled)], [true, false, false]);

  const unmoved = standing([
    [OURS, null],
    [OTHER_SIZE, null],
    [null, null],
  ]);
  assert.deepEqual(unmoved.states, ["old", "changed_old", "missing"]);
  assert.deepEqual([provesUnmoved(unmoved), provesBack(unmoved), provesSettled(unmoved)], [true, false, false]);

  for (const held of [OURS, OTHER_SIZE, OBSTACLE] as End[]) {
    const oldHeld = standing([
      [null, OURS],
      [held, OURS],
      [null, OURS],
    ]);
    assert.equal(provesSettled(oldHeld), false, "something holds an old path");
    const newHeld = standing([
      [OURS, null],
      [OURS, held],
      [OURS, null],
    ]);
    assert.equal(provesUnmoved(newHeld), false, "something holds a new path");
  }
});

test("one file under both names is a rename cut short, not a copy: the move goes on from it", () => {
  const twice = new Map<string, Occupant>([
    [pathKey("media", TALK.from), { ...OURS, id: "one" }],
    [pathKey("media", TALK.to), { ...OURS, id: "one" }],
  ]);
  assert.equal(entryState(TALK, twice), "linked");
  const standing = standingOf([TALK], twice);
  assert.deepEqual(
    [standing.status, provesMoved(standing), provesBack(standing), provesSettled(standing), provesUnmoved(standing)],
    ["partial", false, false, false, false],
  );
  assert.equal(stateOf(OURS, OURS), "both", "two files that look alike are a copy");
});
