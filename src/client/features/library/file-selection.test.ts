import test from "node:test";
import assert from "node:assert/strict";
import type { Job, ScannedFile, TaskStatus } from "../../types";
import { makeJob, makeTaskStatus } from "../../test-fixtures";
import { queueOrder } from "../../../shared/queue-order";
import { libraryItems } from "./library-model";
import { fileRows, rowsForLanguage, rowsInScope, rowsWithState, type FileRow } from "./file-rows";
import { selectionJobs, transcribableVideos } from "./file-selection";

const chi = (status: TaskStatus["status"], jobId: number | null = null) =>
  makeTaskStatus({ taskId: 1, targetLang: "Traditional Chinese", langCode: "chi", status, jobId });
const jpn = (status: TaskStatus["status"], jobId: number | null = null) =>
  makeTaskStatus({ taskId: 2, targetLang: "Japanese", langCode: "jpn", status, jobId });
const subtitled = (name: string, tasks: TaskStatus[]): ScannedFile => ({
  videoPath: `/media/Shows/${name}.mkv`,
  videoName: `${name}.mkv`,
  videoMtime: 1,
  subtitles: [{ srtPath: `/media/Shows/${name}.en.srt`, srtName: `${name}.en.srt`, tasks }],
});

const library = [
  subtitled("Untouched", [chi("new"), jpn("new")]),
  subtitled("Halfway", [chi("done", 1), jpn("pending", 2)]),
  subtitled("Broken", [chi("error", 3), jpn("pending", 4)]),
  subtitled("Running", [chi("translating", 5), jpn("error", 6)]),
];
const jobs: Job[] = [
  makeJob({ id: 1, status: "done" }),
  makeJob({ id: 2, status: "pending", created_at: "2026-12-01 09:00:00" }),
  makeJob({ id: 3, status: "error" }),
  makeJob({ id: 4, status: "pending", created_at: "2026-12-01 08:00:00" }),
  makeJob({ id: 5, status: "translating" }),
  makeJob({ id: 6, status: "error" }),
];
const jobsById = new Map(jobs.map((job) => [job.id, job]));
const queue = queueOrder(jobs, new Set());
const rows: FileRow[] = fileRows(libraryItems(library, jobs, "/media"), jobsById);
const key = (name: string) => `/media/Shows/${name}.mkv`;
const picked = (...names: string[]) => new Set(names.map(key));
test("batch transcription skips existing subtitles, uncertain sources and active work", () => {
  const video = (name: string) => ({ ...subtitled(name, []), subtitles: [] });
  const files: ScannedFile[] = [
    video("Ready"),
    video("Busy"),
    { ...video("Needs review"), intake: { action: "ambiguous", language: "en" } },
    subtitled("Already subtitled", []),
  ];
  const selected = fileRows(libraryItems(files, [], "/media"), new Map());
  assert.deepEqual(
    transcribableVideos(selected, {
      [key("Busy")]: { stage: "preflighting", postAction: "transcribe_only" },
    }),
    [key("Ready")],
  );
});
const actOn = (shown: FileRow[], keys: ReadonlySet<string>) => {
  const { rows: selected, waiting, failed } = selectionJobs(shown, keys, jobsById, queue);
  return { files: selected.map((row) => row.item.name), waiting, failed };
};

test("a selection acts on the waiting and failed languages of the files picked, and of no other file", () => {
  assert.deepEqual(actOn(rows, picked("Halfway", "Broken")), {
    files: ["Halfway.mkv", "Broken.mkv"],
    waiting: [4, 2],
    failed: [3],
  });
  assert.deepEqual(actOn(rows, picked("Halfway")), { files: ["Halfway.mkv"], waiting: [2], failed: [] });
  assert.deepEqual(
    actOn(rows, picked("Running")),
    { files: ["Running.mkv"], waiting: [], failed: [6] },
    "a translating language is neither waiting nor failed",
  );
  assert.deepEqual(actOn(rows, picked("Untouched")), { files: ["Untouched.mkv"], waiting: [], failed: [] });
  assert.deepEqual(actOn(rows, new Set()), { files: [], waiting: [], failed: [] });
});

test("a picked file the filters no longer show is never acted on", () => {
  const failedOnly = rowsWithState(rows, "error");
  assert.deepEqual(actOn(failedOnly, picked("Halfway", "Broken")), {
    files: ["Broken.mkv"],
    waiting: [4],
    failed: [3],
  });
  assert.deepEqual(actOn(rowsInScope(rows, "", "running"), picked("Halfway", "Broken")), {
    files: [],
    waiting: [],
    failed: [],
  });
});

test("with a language chosen, a selection acts on that language's jobs only", () => {
  assert.deepEqual(actOn(rowsForLanguage(rows, "chi"), picked("Halfway", "Broken", "Running")), {
    files: ["Halfway.mkv", "Broken.mkv", "Running.mkv"],
    waiting: [],
    failed: [3],
  });
  assert.deepEqual(actOn(rowsForLanguage(rows, "jpn"), picked("Halfway", "Broken", "Running")), {
    files: ["Halfway.mkv", "Broken.mkv", "Running.mkv"],
    waiting: [4, 2],
    failed: [6],
  });
});

test("a waiting file's every source subtitle counts: both jobs of a language listed twice are acted on", () => {
  const twoSources: ScannedFile = {
    videoPath: "/media/Shows/Twice.mkv",
    videoName: "Twice.mkv",
    videoMtime: 1,
    subtitles: [
      { srtPath: "/media/Shows/Twice.en.srt", srtName: "Twice.en.srt", tasks: [chi("pending", 2)] },
      { srtPath: "/media/Shows/Twice.en.sdh.srt", srtName: "Twice.en.sdh.srt", tasks: [chi("pending", 4)] },
    ],
  };
  const shown = fileRows(libraryItems([twoSources], jobs, "/media"), jobsById);
  assert.deepEqual(actOn(shown, picked("Twice")).waiting, [4, 2]);
});

test("Fix quality in a selection reaches the picked files' finished translations that Fix can correct", () => {
  const counted = jobs.map((job) => (job.id === 1 ? { ...job, quality_tally: { flagged: 4, fixable: 2 } } : job));
  const byId = new Map(counted.map((job) => [job.id, job]));
  const shown = fileRows(libraryItems(library, counted, "/media"), byId);
  assert.deepEqual(selectionJobs(shown, picked("Halfway", "Broken"), byId, queue).fixable, [1]);
  assert.deepEqual(selectionJobs(shown, picked("Broken"), byId, queue).fixable, []);
});
