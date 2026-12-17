import { test } from "node:test";
import assert from "node:assert/strict";
import { alignShorterTranslation } from "./cues.js";

const cue = (start: number, end: number) => ({ type: "cue", data: { start, end, text: "" } });
const track = (...cues: Array<[number, number]>) => ({
  ext: ".srt",
  cues: cues.map(([start, end]) => cue(start, end)),
});

test("of two source cues that start together, a translation takes the row whose end it also keeps", () => {
  const source = track([0, 1000], [2000, 4000], [2000, 3000], [5000, 6000]);
  const translation = track([0, 1000], [2000, 3000], [5000, 6000]);

  assert.deepEqual(alignShorterTranslation(source, translation), [0, 2, 3]);
});

test("a translation whose end times a fix moved still finds its rows by start time", () => {
  const source = track([0, 1000], [2000, 2100], [5000, 6000]);
  const translation = track([2000, 2833], [5000, 6000]);

  assert.deepEqual(alignShorterTranslation(source, translation), [1, 2]);
});

test("after a fix moved its end, a cue among several that start together takes the first of them left", () => {
  const source = track([2000, 2100], [2000, 2200], [5000, 6000]);
  const translation = track([2000, 2833], [2000, 2900]);

  assert.deepEqual(alignShorterTranslation(source, translation), [0, 1]);
});

test("a translation with a cue the source never starts has no alignment", () => {
  const source = track([0, 1000], [2000, 3000], [5000, 6000]);
  const translation = track([0, 1000], [2500, 3000]);

  assert.equal(alignShorterTranslation(source, translation), undefined);
});
