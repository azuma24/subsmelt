import test from "node:test";
import assert from "node:assert/strict";
import type { Job, JobPreview, JobsResponse, ScannedFile, TaskStatus } from "../../types";
import { makeJob, makeTaskStatus } from "../../test-fixtures";
import { libraryItems } from "./library-model";
import { fileRows, fixableJobIds, rowsForLanguage, rowsWithState, stateCounts, type FileRow } from "./file-rows";
import { withPreviewCounts } from "../../hooks/preview-counts";

const chi = (status: TaskStatus["status"], jobId: number | null = null) =>
  makeTaskStatus({ taskId: 1, targetLang: "Traditional Chinese", langCode: "chi", status, jobId });
const jpn = (status: TaskStatus["status"], jobId: number | null = null) =>
  makeTaskStatus({ taskId: 2, targetLang: "Japanese", langCode: "jpn", status, jobId });
const subtitled = (name: string, tasks: TaskStatus[]): ScannedFile => ({
  videoPath: `/media/Serenity/${name}.mkv`,
  videoName: `${name}.mkv`,
  videoMtime: 1,
  subtitles: [{ srtPath: `/media/Serenity/${name}.en.srt`, srtName: `${name}.en.srt`, tasks }],
});

const library = [
  subtitled("Reviewed", [chi("done", 1), jpn("pending", 2)]),
  subtitled("Timed", [chi("error", 3), jpn("done", 4)]),
  subtitled("Clean", [chi("done", 5), jpn("done", 6)]),
  subtitled("Under review", [chi("done", 7)]),
];
const jobs: Job[] = [
  makeJob({ id: 1, status: "done", open_review_flags: 2 }),
  makeJob({ id: 2, status: "pending" }),
  makeJob({ id: 3, status: "error" }),
  makeJob({ id: 4, status: "done", quality_tally: { flagged: 5, fixable: 3 } }),
  makeJob({ id: 5, status: "done", quality_tally: { flagged: 0, fixable: 0 } }),
  makeJob({ id: 6, status: "done" }),
  makeJob({
    id: 7,
    status: "done",
    review_state: "running",
    open_review_flags: 1,
    quality_tally: { flagged: 2, fixable: 0 },
  }),
];
const jobsById = new Map(jobs.map((job) => [job.id, job]));
const rows: FileRow[] = fileRows(libraryItems(library, jobs, "/media"), jobsById);
const names = (shown: FileRow[]) => shown.map((row) => row.item.name);

test("Needs a look lists and counts the files whose finished translations have open review or quality flags", () => {
  assert.deepEqual(names(rowsWithState(rows, "needsLook")), ["Reviewed.mkv", "Timed.mkv", "Under review.mkv"]);
  assert.equal(stateCounts(rows).needsLook, 3);
  assert.equal(stateCounts(rows).attention, 3, "a file with a failure and a flag needs attention only once");
  assert.equal(stateCounts(rows).all, 4, "Needs a look is a view of the files, not a state of its own");
});

test("each finished language carries what it counts; a language not finished carries nothing", () => {
  const flags = (name: string) =>
    Object.fromEntries(
      rows.find((row) => row.item.name === name)?.languages.map(({ task, flags }) => [task.langCode, flags]) ?? [],
    );
  assert.deepEqual(flags("Reviewed.mkv"), { chi: { review: 2, quality: 0 }, jpn: null });
  assert.deepEqual(flags("Timed.mkv"), { chi: null, jpn: { review: 0, quality: 5 } });
  assert.deepEqual(flags("Clean.mkv"), { chi: null, jpn: null });
  assert.deepEqual(flags("Under review.mkv"), { chi: { review: 1, quality: 2 } }, "a review under way keeps the count");
});

test("with a language chosen, Needs a look counts that language's flags alone", () => {
  const japanese = rowsForLanguage(rows, "jpn");
  assert.deepEqual(names(rowsWithState(japanese, "needsLook")), ["Timed.mkv"]);
  assert.equal(stateCounts(japanese).needsLook, 1);
});

test("Fix quality acts on the finished languages that have flags Fix can clear", () => {
  assert.deepEqual(fixableJobIds(rows, jobsById), [4]);
  assert.deepEqual(fixableJobIds(rowsForLanguage(rows, "chi"), jobsById), []);
});

const preview = (partial: Partial<JobPreview>): JobPreview => ({
  status: "done",
  targetLang: "Japanese",
  srtPath: "/media/Serenity/Timed.en.srt",
  outputPath: "/media/Serenity/Timed.ja.srt",
  totalLines: 3,
  lines: [],
  ...partial,
});
const listed: JobsResponse = { jobs, queueRunning: false, currentJobId: null, batches: [], extraction: null };
const flag = (index: number, state: { applied?: boolean; dismissed?: boolean } = {}) => ({
  index,
  issue: "meaning" as const,
  note: "Says Anchor.",
  translation: "Cap sur Serenity.",
  applied: state.applied ?? false,
  dismissed: state.dismissed ?? false,
});

test("a finished job's preview updates its counts in the list at once, and leaves what it did not read", () => {
  const read = preview({
    review: {
      outcome: { status: "reviewed", mode: "flag" },
      flags: [flag(1), flag(2, { dismissed: true }), flag(3, { applied: true })],
    },
    quality: {
      status: "checked",
      counts: [
        { kind: "cps", count: 1, fixable: 0 },
        { kind: "overlap", count: 2, fixable: 2 },
      ],
    },
  });
  const next = withPreviewCounts(listed, 4, read);
  const job = next?.jobs.find((each) => each.id === 4);
  assert.deepEqual([job?.open_review_flags, job?.quality_tally], [1, { flagged: 3, fixable: 2 }]);
  assert.equal(
    next?.jobs.find((each) => each.id === 1),
    listed.jobs[0],
    "other jobs stay as they were",
  );

  const unchecked = withPreviewCounts(listed, 4, preview({ review: { outcome: read.review!.outcome, flags: [] } }));
  assert.deepEqual(unchecked?.jobs.find((each) => each.id === 4)?.quality_tally, { flagged: 5, fixable: 3 });
  assert.equal(withPreviewCounts(listed, 6, preview({})), listed, "a preview with nothing to count changes nothing");
  const gone = withPreviewCounts(listed, 4, preview({ quality: { status: "missing_output" } }));
  assert.equal(gone?.jobs.find((each) => each.id === 4)?.quality_tally, null);
});
