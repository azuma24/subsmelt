import { test } from "node:test";
import assert from "node:assert/strict";
import { entryState, provesBack, provesMoved, sameFile, standingOf, type EntryState } from "./classify.js";
import { pathKey, type Found, type ManifestEntry } from "./manifest.js";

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

type End = Found | null;
const listing = (files: readonly [ManifestEntry, End, End][]) => {
  const found = new Map<string, Found>();
  for (const [file, old, moved] of files) {
    if (old) found.set(pathKey(file.tree, file.from), old);
    if (moved) found.set(pathKey(file.tree, file.to), moved);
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
    ["moved, another file took its old name", OTHER_SIZE, OURS, "new"],
    ["only another file of its name at the old end", OTHER_SIZE, null, "changed"],
    ["only another file of its name at the new end", null, OTHER_SIZE, "changed"],
    ["another file of its name at each end", OTHER_SIZE, OTHER_TIME, "changed"],
  ];
  for (const [name, old, moved, expected] of cases) assert.equal(stateOf(old, moved), expected, name);
});

test("a file of the same size is another file once its time differs by more than a disk's rounding", () => {
  assert.equal(sameFile(OURS, { ...OURS, mtimeMs: OURS.mtimeMs + 2000 }), true);
  assert.equal(sameFile(OURS, { ...OURS, mtimeMs: OURS.mtimeMs - 2000 }), true);
  assert.equal(sameFile(OURS, { ...OURS, mtimeMs: OURS.mtimeMs + 2001 }), false);
  assert.equal(sameFile(OURS, OTHER_SIZE), false);
  assert.equal(stateOf(OTHER_TIME, null), "changed");
  assert.equal(stateOf(null, OTHER_TIME), "changed");
});

test("a file in another tree at the same relative path is not this entry's file", () => {
  const found = new Map([[pathKey("notes", TALK.to), OURS]]);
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
  assert.deepEqual(partial.counts, { old: 2, new: 1, both: 0, blocked: 0, changed: 0, missing: 0 });
});

test("one file that is not provably at exactly one end stops the move, whatever the others show", () => {
  const all = [A, B, C];
  const unprovable: [string, End, End][] = [
    ["missing", null, null],
    ["both", OURS, OURS],
    ["blocked", OURS, OTHER_SIZE],
    ["changed", OTHER_SIZE, null],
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
  found.set(pathKey("media", "YouTube/Serenity/Other talk [anchor00001].m4a"), OURS);
  found.set(pathKey("media", "YouTube/Latest/stray.txt"), OTHER_SIZE);
  found.set(pathKey("media", "YouTube/Latest/New talk [serenity900].m4a"), OURS);
  const standing = standingOf([A, B], found);
  assert.deepEqual([standing.status, standing.total, standing.counts.new], ["done", 2, 2]);

  // The new folder holding only another follow's files is no sign that this move's files arrived.
  const others = new Map([[pathKey("media", "YouTube/Serenity/Other talk [anchor00001].m4a"), OURS]]);
  const lost = standingOf([A, B], others);
  assert.deepEqual([lost.status, lost.counts.missing, provesMoved(lost)], ["stopped", 2, false]);
});

test("a move that lists no file has nothing to prove", () => {
  const standing = standingOf([], new Map());
  assert.deepEqual([standing.status, provesMoved(standing), provesBack(standing)], ["done", true, true]);
});
