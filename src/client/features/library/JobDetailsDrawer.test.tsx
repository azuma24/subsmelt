import test from "node:test";
import assert from "node:assert/strict";
import type { QualityKind, QualityReport } from "../../../shared/quality";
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

test("a job's details say how many transcript lines the cleanup fixed, or why it skipped the file", () => {
  const cleaned = renderDrawer(finished({ transcript_cleanup: JSON.stringify({ status: "cleaned", lines: 4 }) }));
  assert.match(cleaned.text, /Transcript cleanup fixed 4 lines/);
  const skipped = renderDrawer(
    finished({ transcript_cleanup: JSON.stringify({ status: "skipped", reason: "not_transcript" }) }),
  );
  assert.match(skipped.text, /Transcript cleanup skipped: not a transcript SubSmelt wrote/);
  const unanswered = renderDrawer(
    finished({ transcript_cleanup: JSON.stringify({ status: "skipped", reason: "no_answer" }) }),
  );
  assert.match(unanswered.text, /Transcript cleanup skipped: the LLM gave no usable answer.*the next run tries again/);
  assert.doesNotMatch(renderDrawer(finished({})).text, /Transcript cleanup/);
});

const line = (index: number): PreviewLine => ({
  index,
  original: `Line ${index}`,
  translated: `Ligne ${index}`,
  start: index * 1000,
  end: index * 1000 + 900,
});

const preview = (quality?: QualityReport): JobPreview => ({
  status: "done",
  targetLang: "French",
  srtPath: "/media/Serenity/Episode 1.en.srt",
  outputPath: "/media/Serenity/Episode 1.fr.srt",
  totalLines: 2,
  lines: [line(1), line(2)],
  ...(quality && { quality }),
});

const checked = (...counts: [QualityKind, number, number][]): QualityReport => ({
  status: "checked",
  counts: counts.map(([kind, count, fixable]) => ({ kind, count, fixable })),
});

const checking = (lines: Partial<Job>) =>
  finished({ ...lines, quality_options: { transcriptCleanup: false, qualityChecks: true, reviewPass: "off" } });
const seeded = (quality?: QualityReport): QuerySeed => [[["job-preview", 7], preview(quality)]];

test("with quality checks on, a finished job counts its flags by kind and offers one Fix for those a rule clears", () => {
  const drawer = renderDrawer(checking({}), seeded(checked(["cps", 2, 2], ["overlap", 1, 1], ["short", 3, 3])));
  assert.match(drawer.text, /Subtitle quality 2 too fast to read 1 overlaps the next line 3 too short Fix/);
  assert.match(drawer.text, /Fix can correct all of them by rule\./);
  assert.deepEqual(
    drawer.buttons.filter((name) => name === "Fix"),
    ["Fix"],
  );
  assert.ok(drawer.links.includes("Full page"), "the drawer's own primary action stays");
});

test("flags no rule clears are counted apart, with what each kind needs instead", () => {
  const drawer = renderDrawer(
    checking({}),
    seeded(checked(["cps", 3, 1], ["overlap", 1, 0], ["long_line", 527, 415], ["short", 2, 1])),
  );
  assert.match(drawer.text, /Fix can correct 417 of 533 by rule\./);
  for (const sentence of [
    "2 lines cannot stay on screen long enough to read before the next one starts. Shorten their translation in the preview.",
    "1 line starts together with another. Retime it in a subtitle editor, as the preview edits text only.",
    "112 lines need more than two rows. Shorten their translation in the preview, or split them in a subtitle editor.",
    "1 line cannot stay on screen long enough before the next one starts. Retime it in a subtitle editor, as the preview edits text only.",
  ]) {
    assert.ok(drawer.text.includes(sentence), sentence);
  }
  assert.ok(drawer.buttons.includes("Fix"));
});

test("when no rule clears any flag, the drawer says so and offers no Fix", () => {
  const drawer = renderDrawer(checking({}), seeded(checked(["long_line", 4, 0])));
  assert.match(
    drawer.text,
    /4 lines too long Fix cannot correct any of them by rule\. 4 lines need more than two rows\./,
  );
  assert.ok(!drawer.buttons.includes("Fix"));
  const single = renderDrawer(checking({}), seeded(checked(["overlap", 1, 0])));
  assert.match(single.text, /1 overlaps the next line Fix cannot correct it by rule\./);
});

test("a checked output without flags says it has no quality issues and offers no Fix", () => {
  const drawer = renderDrawer(checking({}), seeded(checked()));
  assert.match(drawer.text, /Subtitle quality No quality issues/);
  assert.ok(!drawer.buttons.includes("Fix"));
});

test("an output that is not SRT or VTT says what the checks cover, and a missing one says it is missing", () => {
  const styled = renderDrawer(checking({}), seeded({ status: "unsupported_format" }));
  assert.match(styled.text, /Subtitle quality Quality checks cover SRT and VTT files\./);
  const missing = renderDrawer(checking({}), seeded({ status: "missing_output" }));
  assert.match(missing.text, /Subtitle quality The translated file is missing, so there is nothing to check\./);
  assert.doesNotMatch(missing.text, /SRT and VTT/);
});

test("while the check loads, the section is busy and shows no count yet", () => {
  const loading = renderDrawer(checking({}), []);
  assert.match(loading.html, /aria-busy="true"/);
  assert.match(loading.text, /Subtitle quality Checking subtitle quality…/);
  assert.doesNotMatch(loading.text, /quality issue|too fast|too short|too long/);
});

test("a check that could not be read says so and offers Retry", () => {
  const drawer = renderDrawer(checking({}), [[["job-preview", 7], new SeededError("HTTP 500")]]);
  assert.match(drawer.text, /Could not read the quality check for this file\./);
  assert.ok(drawer.buttons.includes("Retry"));
});

test("with quality checks off in the job's folder, or before the job finishes, the details show no quality section", () => {
  const flagged: QuerySeed[number] = [["job-preview", 7], preview(checked(["cps", 1, 1]))];
  const off = renderDrawer(finished({}), [[["settings"], { quality_checks: "1" }], flagged]);
  const translating = renderDrawer(checking({ status: "translating" }), [flagged]);
  for (const drawer of [off, translating]) {
    assert.doesNotMatch(drawer.text, /Subtitle quality|too fast to read/);
  }
});

test("the translation review follows the quality section in a finished job's details", () => {
  const review = { outcome: { status: "reviewed", mode: "flag" }, flags: [] } as const;
  const drawer = renderDrawer(checking({ review_pass: JSON.stringify(review.outcome) }), [
    [["job-preview", 7], { ...preview(checked()), review }],
  ]);
  assert.match(
    drawer.text,
    /Subtitle quality No quality issues Translation review Review found no meaning errors Tokens/,
  );
});
