import assert from "node:assert/strict";
import { test } from "node:test";
import { correctionFile, readCorrectionFile } from "./correction-file";
import { newList, newRule } from "./model";

const list = {
  ...newList("Names", "Shows"),
  rules: [{ ...newRule("Serenity", "Sereniti"), confirm: true, except: ["Shows/Outro.eng.srt"] }],
};
const other = { ...newList("Second", ""), rules: [newRule("Anchor", "AnKor")] };

test("a corrections file keeps list order and adds only missing lists", () => {
  const text = correctionFile([list, other]);
  assert.deepEqual(readCorrectionFile(text, []), { additions: [list, other] });
  assert.deepEqual(readCorrectionFile(text, [list]), { additions: [other] });
  assert.deepEqual(readCorrectionFile(text, [list, other]), { error: "importDuplicate" });
  assert.deepEqual(readCorrectionFile(correctionFile([other, { ...list, enabled: false }]), [list]), {
    error: "importConflict",
  });
  assert.deepEqual(readCorrectionFile(correctionFile([{ ...other, rules: list.rules }]), [list]), {
    error: "importConflict",
  });
});

test("a damaged entry, missing file exception or broadened scope rejects the entire file", () => {
  const rule = list.rules[0];
  for (const invalid of [
    "{",
    "[]",
    JSON.stringify({ settings: { correction_rule_sets: "[]" } }),
    correctionFile([list, list]),
    ...[
      { ...list, paths: ["../Outside"] },
      { ...list, paths: ["Shows/.."] },
      { ...list, rules: [{}] },
      { ...list, rules: [{ ...rule, except: ["../Other"] }] },
      { ...list, rules: [{ ...rule, languages: [null] }] },
      { ...list, rules: [{ ...rule, replace: null }] },
      { ...list, rules: [{ ...rule, stage: "unknown" }] },
      { ...list, rules: [{ ...rule, id: "__proto__" }] },
    ].map((broken) => JSON.stringify([other, broken])),
  ]) {
    assert.deepEqual(readCorrectionFile(invalid, []), { error: "importInvalid" });
  }
});

test("import checks rules against the destination before adding any list", () => {
  const opposite = { ...newList("Reverse", "Shows"), rules: [newRule("AnKor", "Anchor")] };
  const result = readCorrectionFile(correctionFile([opposite]), [other]);
  assert.ok("issue" in result);
  assert.equal(result.issue.code, "listsConflict");
});
