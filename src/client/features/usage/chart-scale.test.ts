import test from "node:test";
import assert from "node:assert/strict";
import { axisCost, axisTokens, niceTicks, placeAxisLabels } from "./chart-scale";

test("y ticks climb in clean steps to a ceiling at or above the peak", () => {
  assert.deepEqual(niceTicks(78_400), [0, 50_000, 100_000]);
  assert.deepEqual(niceTicks(0.22), [0, 0.1, 0.2, 0.3]);
  assert.deepEqual(niceTicks(1_250), [0, 500, 1_000, 1_500]);
  assert.deepEqual(niceTicks(0), [0, 1]);
});

const bars = (count: number, band: number) => Array.from({ length: count }, (_, i) => i * band + band / 2);
const extents = (labels: ReturnType<typeof placeAxisLabels>, width: number) =>
  labels.map(({ x, anchor }) =>
    anchor === "start" ? [x, x + width] : anchor === "end" ? [x - width, x] : [x - width / 2, x + width / 2],
  );

test("axis labels always name the newest bar and never come closer than the gap", () => {
  const width = 54;
  const placed = placeAxisLabels(bars(24, 20), Array(24).fill(width), { left: 0, right: 480 }, 16);
  assert.equal(placed.at(-1)?.index, 23);
  const spans = extents(placed, width);
  for (let i = 1; i < spans.length; i++)
    assert.ok(spans[i][0] - spans[i - 1][1] >= 16, `labels ${i - 1} and ${i} touch`);
  assert.deepEqual(placeAxisLabels([], [], { left: 0, right: 100 }, 16), []);
  assert.deepEqual(
    placeAxisLabels(bars(7, 140), Array(7).fill(40), { left: 0, right: 980 }, 16).map((l) => l.index),
    [0, 1, 2, 3, 4, 5, 6],
  );
});

test("axis labels sit the same number of bars apart, so their spacing reads as a scale", () => {
  for (const [count, band, width] of [
    [24, 20, 54],
    [30, 11, 40],
    [48, 9, 52],
  ] as const) {
    const indexes = placeAxisLabels(
      bars(count, band),
      Array(count).fill(width),
      { left: 0, right: count * band },
      16,
    ).map((l) => l.index);
    const strides = new Set(indexes.slice(1).map((index, i) => index - indexes[i]));
    assert.equal(strides.size, 1, `labels at bars ${indexes.join(", ")} are unevenly spaced`);
  }
});

test("an edge label is pulled inside the plot, and its neighbour gives way to it", () => {
  const placed = placeAxisLabels([10, 30, 50, 70, 90], Array(5).fill(30), { left: 0, right: 100 }, 4);
  assert.deepEqual(placed.at(-1), { index: 4, x: 100, anchor: "end" });
  assert.deepEqual(placed[0], { index: 0, x: 0, anchor: "start" });
  assert.deepEqual(
    placed.map((l) => l.index),
    [0, 2, 4],
  );
});

test("axis labels stay short", () => {
  assert.deepEqual([0, 950, 2_500, 100_000, 1_250_000].map(axisTokens), ["0", "950", "2.5k", "100k", "1.25M"]);
  assert.deepEqual([0, 0.005, 0.1, 0.3, 250].map(axisCost), ["$0", "$0.005", "$0.10", "$0.30", "$250"]);
});
