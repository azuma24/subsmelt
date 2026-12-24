import "../scratch-state.fixtures.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_OUTPUT_PATTERN } from "../config.js";
import { caseKey } from "../media-paths.js";
import { findTaskOutputs } from "./task-outputs.js";

const english = {
  target_lang: "English",
  lang_code: "eng",
  output_pattern: DEFAULT_OUTPUT_PATTERN,
  former_lang_codes: ["legacy", "fra"],
};
const chinese = { target_lang: "Traditional Chinese", lang_code: "chi", output_pattern: DEFAULT_OUTPUT_PATTERN };
const dir = process.env.DATA_DIR!;
const file = (name: string) => path.join(dir, name);

test("indexed output matching agrees with full pattern expansion in task and file order", () => {
  const files = [
    "Show/🌙.Season.2.jpn.sdh.ass",
    "Show/🌙.Season.2.ZH-TW.SRT",
    "Show/🌙.Season.2.Legacy.srt",
    "Show/🌙.Season.2.fra.srt",
    "show/🌙.Season.2.eng.srt",
    "Lone.en.srt",
    "The.Office.UK.ssa",
    "THE.OFFICE.UK.english.srt",
    "日本語.en.vtt",
    "日本語.chi.srt",
    "Lone.SRT.en.vtt",
    "Lone.SRT.en.eng.srt",
    "Title.IT.srt",
    "Title.it.srt",
    "Title.eng.srt",
  ].map(file);
  const tasks = [english, chinese];
  // An uppercase extension invokes custom pattern expansion but has the same case key.
  const generic = tasks.map((task) => ({ ...task, output_pattern: "{{name}}.{{lang_code}}.SRT" }));
  const matches = [...findTaskOutputs(files, tasks)];
  assert.deepEqual(matches, [...findTaskOutputs(files, generic)]);
  assert.deepEqual(
    matches,
    [2, 1, 7, 9, 14].map((i) => caseKey(files[i])),
  );
  assert.deepEqual([...findTaskOutputs(files.reverse(), tasks)], [...findTaskOutputs(files, generic)]);
});

test("mutual translations use mtime, then shorter name and lexical order", () => {
  const files = ["Film.eng.srt", "Film.chi.srt", "Film.en.srt"].map(file);
  for (const path of files) {
    fs.writeFileSync(path, "");
    fs.utimesSync(path, 10, 10);
  }
  const outputs = () => [...findTaskOutputs(files, [english, chinese])].map((key) => path.basename(key)).sort();
  assert.deepEqual(outputs(), ["film.chi.srt", "film.eng.srt"]);
  fs.utimesSync(files[2], 20, 20);
  assert.deepEqual(outputs(), ["film.en.srt", "film.eng.srt"]);
  fs.utimesSync(files[0], 1, 1);
  assert.deepEqual(outputs(), ["film.chi.srt", "film.en.srt"]);
});

test("custom patterns and context-sensitive names retain full expansion", () => {
  const custom = { ...chinese, output_pattern: "sub-{{name}}.{{lang_code}}.{{ext}}" };
  const files = ["Film.jpn.VTT", "sub-film.chi.vtt", "Film.ENG.SRT"].map(file);
  assert.deepEqual([...findTaskOutputs(files, [custom, english])], files.slice(1).map(caseKey));
  for (const [source, output] of [
    ["ΟΣ.srt", "ΟΣ.eng.srt"],
    ["{{lang_code}}.srt", "eng.eng.srt"],
  ]) {
    assert.deepEqual([...findTaskOutputs([file(source), file(output)], [english])], [caseKey(file(output))]);
  }
});
