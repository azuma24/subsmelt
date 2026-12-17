import test from "node:test";
import assert from "node:assert/strict";
import { changedSpans } from "./cleanup-diff";

test("a fixed word in a spaced language is marked whole in both lines", () => {
  assert.deepEqual(changedSpans("I think their going home", "I think they're going home"), {
    before: { head: "I think ", changed: "their", tail: " going home" },
    after: { head: "I think ", changed: "they're", tail: " going home" },
  });
});

test("a fixed character in Chinese is marked alone, since words there have no spaces", () => {
  assert.deepEqual(changedSpans("今天天汽很好", "今天天气很好"), {
    before: { head: "今天天", changed: "汽", tail: "很好" },
    after: { head: "今天天", changed: "气", tail: "很好" },
  });
});

test("added punctuation is marked without the word before it", () => {
  assert.deepEqual(changedSpans("we land at noon", "we land at noon."), {
    before: { head: "we land at noon", changed: "", tail: "" },
    after: { head: "we land at noon", changed: ".", tail: "" },
  });
});

test("two fixes in one line are marked as one stretch from the first to the last", () => {
  const { before, after } = changedSpans("serenity sails at nine tonite", "Serenity sails at nine tonight");
  assert.equal(before.changed, "serenity sails at nine tonite");
  assert.equal(after.changed, "Serenity sails at nine tonight");
});
