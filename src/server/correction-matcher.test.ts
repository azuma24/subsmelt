import "./scratch-state.fixtures.js";
import assert from "node:assert/strict";
import test from "node:test";
import { compileCorrectionsFor, correctCueText as preview, type CorrectionRule } from "../shared/corrections.js";
import { correctCueText } from "./correction-matcher.js";
import { native } from "./native.js";

function rule(find: string, replace: string, overrides: Partial<CorrectionRule> = {}): CorrectionRule {
  return {
    id: find,
    find,
    replace,
    stage: "both",
    match: "phrase",
    caseSensitive: true,
    languages: [],
    enabled: true,
    ...overrides,
  };
}

test("large correction lists match the settings preview for overlapping, cascading and mandatory rules", () => {
  const rules = [
    rule("catalog", "list"),
    rule("cat", "pet"),
    ...Array.from({ length: 40 }, (_, i) => rule(`NoMatch${i}`, "unused")),
    rule("list", "kit"),
    rule("(?<name>kit)!", "$<name>ten", { match: "regex" }),
    rule("kitten", "Cat", { match: "word" }),
    rule("CAT", "猫", { caseSensitive: false }),
    rule("猫", "🐈"),
    rule("🐈", "pet"),
    rule("pet", "🐾", { match: "word" }),
    rule("x", "y"),
  ];
  const compiled = compileCorrectionsFor(
    [{ rules, name: "test", id: "test", paths: [""], enabled: true }],
    "show.srt",
    "source",
  );
  const cases = [
    "",
    "catalog!",
    "cat catalog!",
    "猫と猫",
    "超級kitten網路",
    "<i>cat</i> {cat}\\Ncat",
    "ca\nt",
    "x".repeat(600),
    "CAT 🔊 🐈",
    "unchanged",
  ];
  const actual = {};
  const expected = {};
  for (const text of cases) {
    assert.deepEqual(correctCueText(text, compiled, actual), preview(text, compiled, expected));
  }
  assert.equal(correctCueText("catalog!", compiled).text, "🐾");
});

test("native matching selects by rule order, considers duplicate literals and rechecks the current text", {
  skip: !native,
}, () => {
  const matcher = new native!.CorrectionMatcher(["catalog", "cat", "", "cat", "kit"]);
  assert.equal(matcher.nextIndex("cat catalog", 0), 0);
  assert.equal(matcher.nextIndex("cat", 1), 1);
  assert.equal(matcher.nextIndex("none", 1), 2);
  assert.equal(matcher.nextIndex("cat", 3), 3);
  assert.equal(matcher.nextIndex("kit", 3), 4);
  assert.equal(matcher.nextIndex("", 3), 5);
});
