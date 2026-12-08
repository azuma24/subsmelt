import test from "node:test";
import assert from "node:assert/strict";
import type { QualityFlag, QualityKind } from "../../../shared/quality";
import { renderPage, SeededError, type QuerySeed } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import type { Job, JobPreview, PreviewLine } from "../../types";
import { JobDetailsDrawer } from "./JobDetailsDrawer";

const renderDrawer = (job: Job, seed: QuerySeed = []) =>
  renderPage(<JobDetailsDrawer job={job} open onClose={() => {}} onOpenLogs={() => {}} />, seed);

const finished = (lines: Partial<Job>) =>
  makeJob({
    id: 7,
    status: "done",
    srt_path: "/media/Serenity/Episode 1.en.srt",
    output_path: "/media/Serenity/Episode 1.fr.srt",
    total_cues: 120,
    completed_cues: 120,
    ...lines,
  });

test("a finished job's details say how many lines kept their source text and stayed untranslated", () => {
  const drawer = renderDrawer(finished({ kept_source_lines: 3, untranslated_lines: 1 }));
  assert.match(drawer.text, /120 \/ 120 3 lines kept their source text 1 line stayed untranslated/);
});

test("a job whose every line was translated shows no such note", () => {
  const drawer = renderDrawer(finished({ kept_source_lines: 0, untranslated_lines: 0 }));
  assert.doesNotMatch(drawer.text, /kept their source text|stayed untranslated/);
});

const flag = (index: number, kind: QualityKind): QualityFlag => ({ index, kind, value: 1, limit: 0 });

const line = (index: number, flags?: QualityFlag[]): PreviewLine => ({
  index,
  original: `Line ${index}`,
  translated: `Ligne ${index}`,
  start: index * 1000,
  end: index * 1000 + 900,
  ...(flags ? { flags } : {}),
});

const preview = (lines: PreviewLine[]): JobPreview => ({
  targetLang: "French",
  srtPath: "/media/Serenity/Episode 1.en.srt",
  outputPath: "/media/Serenity/Episode 1.fr.srt",
  totalLines: lines.length,
  lines,
});

const checksOn: QuerySeed[number] = [["settings"], { quality_checks: "1" }];

test("with quality checks on, a finished job counts its flagged lines by kind and offers one Fix", () => {
  const lines = [
    line(1, [flag(1, "short"), flag(1, "cps")]),
    line(2, [flag(2, "overlap")]),
    line(3, []),
    line(4, [flag(4, "cps"), flag(4, "long_line")]),
    line(5, [flag(5, "short")]),
    line(6, [flag(6, "short")]),
  ];
  const drawer = renderDrawer(finished({ quality_flags: 7 }), [checksOn, [["job-preview", 7], preview(lines)]]);
  assert.match(
    drawer.text,
    /Subtitle quality 2 too fast to read 1 overlaps the next line 1 line too long 3 too short Fix/,
  );
  assert.deepEqual(
    drawer.buttons.filter((name) => name === "Fix"),
    ["Fix"],
  );
  assert.ok(drawer.links.includes("Full page"), "the drawer's own primary action stays");
});

test("a checked output without flags says it has no quality issues and offers no Fix", () => {
  const drawer = renderDrawer(finished({ quality_flags: 0 }), [checksOn, [["job-preview", 7], preview([line(1, [])])]]);
  assert.match(drawer.text, /Subtitle quality No quality issues/);
  assert.ok(!drawer.buttons.includes("Fix"));
});

test("an output whose lines carry no flags says the checks cover SRT and VTT files", () => {
  const drawer = renderDrawer(finished({}), [checksOn, [["job-preview", 7], preview([line(1)])]]);
  assert.match(drawer.text, /Subtitle quality Quality checks cover SRT and VTT files\./);
});

test("while the check loads, the section is busy and shows the count stored on the job", () => {
  const stored = renderDrawer(finished({ quality_flags: 4 }), [checksOn]);
  assert.match(stored.html, /aria-busy="true"/);
  assert.match(stored.text, /Subtitle quality Checking subtitle quality… 4 quality issues/);

  const unknown = renderDrawer(finished({ quality_flags: null }), [checksOn]);
  assert.match(unknown.text, /Subtitle quality Checking subtitle quality…/);
  assert.doesNotMatch(unknown.text, /quality issues/);
});

test("a check that could not be read says so and offers Retry", () => {
  const drawer = renderDrawer(finished({}), [checksOn, [["job-preview", 7], new SeededError("HTTP 500")]]);
  assert.match(drawer.text, /Could not read the quality check for this file\./);
  assert.ok(drawer.buttons.includes("Retry"));
});

test("with quality checks off, or before the job finishes, the details show no quality section", () => {
  const flagged: QuerySeed[number] = [["job-preview", 7], preview([line(1, [flag(1, "cps")])])];
  const off = renderDrawer(finished({}), [[["settings"], { quality_checks: "0" }], flagged]);
  const translating = renderDrawer(finished({ status: "translating" }), [checksOn, flagged]);
  for (const drawer of [off, translating]) {
    assert.doesNotMatch(drawer.text, /Subtitle quality|too fast to read/);
  }
});
