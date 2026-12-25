import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-correction-limit-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = path.join(root, "media");
const { CORRECTION_LIMIT } = await import("./correction-limit.js");
const { correctTexts } = await import("./correction-matcher.js");
const { correctSubtitleContent, correctSubtitleFile } = await import("./corrections.js");
const { checkCorrections } = await import("./translator/correction-check.js");
import { compileCorrectionsFor, type CorrectionRule } from "../shared/corrections.js";

CORRECTION_LIMIT.ms = 200;

const RUNAWAY_LINE = `${"a".repeat(40)}!`;
const SRT = `1\n00:00:00,000 --> 00:00:01,000\nSereniti ${RUNAWAY_LINE}\n`;

const rule = (find: string, replace: string, extra: Partial<CorrectionRule> = {}): CorrectionRule => ({
  id: find,
  find,
  replace,
  stage: "source",
  match: "word",
  caseSensitive: true,
  languages: [],
  enabled: true,
  ...extra,
});
const compile = (...rules: CorrectionRule[]) =>
  compileCorrectionsFor([{ id: "set", name: "", enabled: true, paths: [""], rules }], "", "source", []);
const good = rule("Sereniti", "Serenity");
const regex = (find: string, extra: Partial<CorrectionRule> = {}) => rule(find, "b", { match: "regex", ...extra });

test("a regular expression that never ends is left out, and the other rules still apply", () => {
  const { texts, counts, rules } = correctTexts([`Sereniti ${RUNAWAY_LINE}`], compile(regex("(a+)+$"), good));
  assert.deepEqual(texts, [`Serenity ${RUNAWAY_LINE}`]);
  assert.deepEqual(counts, { Sereniti: 1 });
  assert.deepEqual(
    rules.map((item) => item.rule.id),
    ["Sereniti"],
  );
});

test("a file is corrected by the rules that are fast enough", () => {
  const file = path.join(root, "Talk.en.srt");
  fs.writeFileSync(file, SRT);
  const result = correctSubtitleFile(file, compile(good, regex("(a+a+)+$")));
  assert.deepEqual([result.total, result.error], [1, undefined]);
  assert.match(fs.readFileSync(file, "utf8"), /Serenity a+!/);
});

test("the error names the expression, and the next file does not wait for it again", () => {
  const rules = compile(regex("(aa?)+$"));
  const correct = () => correctSubtitleContent(SRT, "srt", rules);
  assert.throws(correct, /The regular expression "\(aa\?\)\+\$" takes too long/);
  const started = performance.now();
  assert.throws(correct, /takes too long/);
  assert.ok(performance.now() - started < CORRECTION_LIMIT.ms / 2);
});

test("a rule checked with the translator that never ends asks nothing", async () => {
  const asked: string[] = [];
  const rules = compile(regex("(a|aa)+$", { confirm: true }), { ...good, confirm: true });
  const result = await checkCorrections([`Sereniti ${RUNAWAY_LINE}`], rules, async (prompt) => {
    asked.push(prompt);
    return '[{"id": 0, "replace": true}]';
  });
  assert.equal(asked.length, 1);
  assert.deepEqual(result.texts, [`Serenity ${RUNAWAY_LINE}`]);
});

test("an ordinary regular expression runs as before", () => {
  const { texts, counts } = correctTexts(["AnKor and Ankor"], compile(regex("An[kK]or", { replace: "Anchor" })));
  assert.deepEqual(texts, ["Anchor and Anchor"]);
  assert.deepEqual(counts, { "An[kK]or": 2 });
});
