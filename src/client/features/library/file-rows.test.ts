import test from "node:test";
import assert from "node:assert/strict";
import type { Job, ScannedFile, TaskStatus } from "../../types";
import { makeJob, makeTaskStatus } from "../../test-fixtures";
import { libraryItems } from "./library-model";
import {
  FILE_STATES,
  fileRows,
  rowsForLanguage,
  rowsInScope,
  rowsWithState,
  sortRows,
  stateCounts,
  type FileRow,
} from "./file-rows";

const MEDIA = "/media";
const chi = (status: TaskStatus["status"], jobId: number | null = null) =>
  makeTaskStatus({ taskId: 1, targetLang: "Traditional Chinese", langCode: "chi", status, jobId });
const jpn = (status: TaskStatus["status"], jobId: number | null = null) =>
  makeTaskStatus({ taskId: 2, targetLang: "Japanese", langCode: "jpn", status, jobId });

const subtitled = (name: string, tasks: TaskStatus[], folder = "Shows"): ScannedFile => ({
  videoPath: `/media/${folder}/${name}.mkv`,
  videoName: `${name}.mkv`,
  videoMtime: 1,
  subtitles: [{ srtPath: `/media/${folder}/${name}.en.srt`, srtName: `${name}.en.srt`, tasks }],
});
const bare = (name: string, folder = "Movies"): ScannedFile => ({
  videoPath: `/media/${folder}/${name}.mkv`,
  videoName: `${name}.mkv`,
  videoMtime: 1,
  subtitles: [],
});

const rowsOf = (files: ScannedFile[], jobs: Job[] = []): FileRow[] =>
  fileRows(libraryItems(files, jobs, MEDIA), new Map(jobs.map((job) => [job.id, job])));
const states = (rows: FileRow[]) => Object.fromEntries(rows.map((row) => [row.item.name, row.state]));

const library = [
  subtitled("Untouched", [chi("new"), jpn("new")]),
  subtitled("Halfway", [chi("done", 1), jpn("pending", 2)]),
  subtitled("Broken", [chi("error", 3), jpn("done", 4)]),
  bare("Silent"),
];
const jobs = [
  makeJob({ id: 1, status: "done" }),
  makeJob({ id: 2, status: "pending" }),
  makeJob({ id: 3, status: "error" }),
  makeJob({ id: 4, status: "done" }),
];

test("each file is in exactly one state, the one that says what it needs next", () => {
  assert.deepEqual(states(rowsOf(library, jobs)), {
    "Untouched.mkv": "notQueued",
    "Halfway.mkv": "queue",
    "Broken.mkv": "error",
    "Silent.mkv": "needsTranscription",
  });
});

test("each chip counts exactly the files it shows, and the chips add up to All", () => {
  const rows = rowsOf(library, jobs);
  const counts = stateCounts(rows);
  assert.deepEqual(counts, {
    all: 4,
    attention: 2,
    error: 1,
    queue: 1,
    needsTranscription: 1,
    notQueued: 1,
    manual: 0,
    done: 0,
    needsLook: 0,
  });
  for (const state of FILE_STATES) assert.equal(rowsWithState(rows, state).length, counts[state], state);
  assert.equal(rowsWithState(rows, "all").length, counts.all);
  assert.equal(
    FILE_STATES.reduce((sum, state) => sum + counts[state], 0),
    counts.all,
  );
});

test("a file is Done once its last language finishes, not while one still waits", () => {
  const finished = jobs.map((job) => (job.id === 2 ? { ...job, status: "done" } : job));
  const rows = rowsOf(library, finished);
  assert.equal(states(rows)["Halfway.mkv"], "done");
  assert.equal(stateCounts(rows).queue, 0);
  assert.equal(stateCounts(rows).done, 1);
});

test("a language filter states each file by that language alone, and leaves out files without it", () => {
  const rows = rowsOf(library, jobs);
  assert.deepEqual(states(rowsForLanguage(rows, "chi")), {
    "Untouched.mkv": "notQueued",
    "Halfway.mkv": "done",
    "Broken.mkv": "error",
  });
  assert.deepEqual(states(rowsForLanguage(rows, "jpn")), {
    "Untouched.mkv": "notQueued",
    "Halfway.mkv": "queue",
    "Broken.mkv": "done",
  });
  assert.deepEqual(
    rowsForLanguage(rows, "jpn").map((row) => row.languages.map(({ task }) => task.langCode)),
    [["jpn"], ["jpn"], ["jpn"]],
    "a row keeps only the chosen language",
  );
  assert.deepEqual(rowsForLanguage(rows, "kor"), []);
  assert.deepEqual(rowsForLanguage(rows, ""), rows);
});

test("with a language chosen, Failed counts and lists exactly the files whose language failed", () => {
  const japanese = rowsForLanguage(rowsOf(library, jobs), "jpn");
  assert.deepEqual(stateCounts(japanese), {
    all: 3,
    attention: 0,
    error: 0,
    queue: 1,
    needsTranscription: 0,
    notQueued: 1,
    manual: 0,
    done: 1,
    needsLook: 0,
  });
  const chinese = rowsForLanguage(rowsOf(library, jobs), "chi");
  assert.deepEqual(
    rowsWithState(chinese, "error").map((row) => row.item.name),
    ["Broken.mkv"],
  );
});

test("attention excludes videos with automatic next steps and active transcriptions", () => {
  const rows = rowsOf([
    bare("Waiting"),
    bare("Failed"),
    bare("Running"),
    { ...bare("Embedded"), intake: { action: "embedded", track: 1, language: "en" } },
    { ...bare("Choice"), intake: { action: "ambiguous", language: "en" } },
    subtitled("No language", []),
  ]);
  const progress = {
    "/media/Movies/Running.mkv": { stage: "transcribing", postAction: "transcribe_only" },
    "/media/Movies/Failed.mkv": { stage: "failed", postAction: "transcribe_only" },
  } as const;
  assert.equal(stateCounts(rows, progress).attention, 4);
  assert.deepEqual(
    rowsWithState(rows, "attention", progress).map((row) => row.item.name),
    ["Waiting.mkv", "Failed.mkv", "Choice.mkv", "No language.mkv"],
  );
});

test("a language found already translated on disk counts as done", () => {
  const onDisk = { ...chi("skipped"), outputExists: true };
  assert.equal(states(rowsOf([subtitled("Found", [onDisk])]))["Found.mkv"], "done");
});

test("in a folder left alone, work nobody started is Manual only, but a failure or a queued job still shows", () => {
  const leftAlone = { reason: "manual", folder: "Archive" } as const;
  const rows = rowsOf(
    [
      { ...bare("Old film", "Archive"), leftAlone },
      { ...subtitled("Old show", [chi("new")], "Archive"), leftAlone },
      { ...subtitled("Tried once", [chi("error", 3)], "Archive"), leftAlone },
      { ...subtitled("Picked by hand", [chi("pending", 2)], "Archive"), leftAlone },
      { ...subtitled("Finished", [chi("done", 1)], "Archive"), leftAlone },
    ],
    jobs,
  );
  assert.deepEqual(states(rows), {
    "Old film.mkv": "manual",
    "Old show.mkv": "manual",
    "Tried once.mkv": "error",
    "Picked by hand.mkv": "queue",
    "Finished.mkv": "done",
  });
});

test("a subtitle no language applies to is listed under All and under no chip", () => {
  const notes: ScannedFile = {
    videoPath: null,
    videoName: null,
    videoMtime: null,
    subtitles: [{ srtPath: "/media/Docs/Notes.srt", srtName: "Notes.srt", tasks: [] }],
  };
  const rows = rowsOf([...library, notes], jobs);
  assert.equal(states(rows)["Notes.srt"], null);
  const counts = stateCounts(rows);
  assert.equal(counts.all, 5);
  assert.equal(
    FILE_STATES.reduce((sum, state) => sum + counts[state], 0),
    4,
  );
  assert.ok(rowsWithState(rows, "all").some((row) => row.item.name === "Notes.srt"));
});

test("a job queued after the scan shows on its file at once", () => {
  const queued = makeJob({
    id: 9,
    status: "pending",
    task_id: 1,
    lang_code: "chi",
    target_lang: "Traditional Chinese",
    srt_path: "/media/Shows/Untouched.en.srt",
  });
  const rows = rowsOf([subtitled("Untouched", [chi("new"), jpn("new")])], [queued]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "queue");
  const languages = new Map(rows[0].languages.map(({ task, status }) => [task.langCode, status]));
  assert.deepEqual(Object.fromEntries(languages), { chi: "pending", jpn: "new" });
});

test("a finished translation whose file was deleted needs translating again, not Done", () => {
  const finished = makeJob({
    id: 9,
    status: "done",
    task_id: 1,
    lang_code: "chi",
    target_lang: "Traditional Chinese",
    srt_path: "/media/Shows/Deleted.en.srt",
  });
  const rows = rowsOf([subtitled("Deleted", [chi("new")])], [finished]);
  assert.equal(rows[0].state, "notQueued");
  assert.deepEqual(
    rows[0].languages.map(({ task, status }) => [task.langCode, status]),
    [["chi", "new"]],
  );
});

test("the folder takes its subfolders along, and search needs every word somewhere in the path", () => {
  const rows = rowsOf([
    subtitled("Pilot", [chi("new")], "Serenity/Season 1"),
    subtitled("Finale", [chi("new")], "Serenity/Season 2"),
    subtitled("Pilot", [chi("new")], "Serenity Extras"),
    bare("Arrival"),
  ]);
  const keys = (scoped: FileRow[]) => scoped.map((row) => row.item.key);
  assert.deepEqual(keys(rowsInScope(rows, "Serenity", "")), [
    "/media/Serenity/Season 1/Pilot.mkv",
    "/media/Serenity/Season 2/Finale.mkv",
  ]);
  assert.deepEqual(keys(rowsInScope(rows, "", "pilot season")), ["/media/Serenity/Season 1/Pilot.mkv"]);
  assert.deepEqual(keys(rowsInScope(rows, "", "  ")), keys(rows));
});

test("sorting covers both directions, absent dates last and stable ties, without touching the input", () => {
  const source: ScannedFile[] = [
    { videoPath: "/media/Z/B.mkv", videoName: "B.mkv", videoMtime: 10, subtitles: [] },
    { videoPath: "/media/A/A.mkv", videoName: "A.mkv", videoMtime: 20, subtitles: [] },
    { videoPath: "/media/Z/A.mkv", videoName: "A.mkv", videoMtime: 20, subtitles: [] },
    {
      videoPath: null,
      videoName: null,
      videoMtime: null,
      subtitleMtime: 5,
      subtitles: [{ srtPath: "/media/A/C.srt", srtName: "C.srt", tasks: [] }],
    },
    {
      videoPath: null,
      videoName: null,
      videoMtime: null,
      subtitles: [{ srtPath: "/media/A/D.srt", srtName: "D.srt", tasks: [] }],
    },
  ];
  const rows = rowsOf(source);
  const keys = (sorted: FileRow[]) => sorted.map((row) => row.item.key);
  const [a, az, b, c, d] = ["/media/A/A.mkv", "/media/Z/A.mkv", "/media/Z/B.mkv", "/media/A/C.srt", "/media/A/D.srt"];
  assert.deepEqual(keys(sortRows(rows, "name-asc")), [a, az, b, c, d]);
  assert.deepEqual(keys(sortRows(rows, "name-desc")), [d, c, b, a, az]);
  assert.deepEqual(keys(sortRows(rows, "date-desc")), [a, az, b, c, d]);
  assert.deepEqual(keys(sortRows(rows, "date-asc")), [c, b, a, az, d]);
  assert.deepEqual(keys(rows), [b, a, az, c, d]);
});

test("job-only rows in a folder the scan skips sort by the dates the scan gives them", () => {
  const tube = "/media/YouTube Playlist Downloads/AI";
  const jobsOnly = ["Alpha", "Beta", "Gamma"].map((name, i) =>
    makeJob({ id: 40 + i, srt_path: `${tube}/${name}.en.srt`, video_path: `${tube}/${name}.m4a` }),
  );
  const mtimes = { [`${tube}/Alpha.en.srt`]: 20, [`${tube}/Beta.en.srt`]: 30, [`${tube}/Gamma.en.srt`]: 10 };
  const rows = fileRows(libraryItems([], jobsOnly, MEDIA, mtimes), new Map(jobsOnly.map((job) => [job.id, job])));
  const names = (sorted: FileRow[]) => sorted.map((row) => row.item.name);
  assert.deepEqual(names(sortRows(rows, "date-desc")), ["Beta.en.srt", "Alpha.en.srt", "Gamma.en.srt"]);
  assert.deepEqual(names(sortRows(rows, "date-asc")), ["Gamma.en.srt", "Alpha.en.srt", "Beta.en.srt"]);
});

test("job-only rows in a folder the scan skips show what is on disk: no source, no row; no output, not translated", () => {
  const tube = "/media/YouTube Playlist Downloads/AI";
  const done = (id: number, name: string) =>
    makeJob({
      id,
      status: "done",
      task_id: 1,
      srt_path: `${tube}/${name}.en.srt`,
      output_path: `${tube}/${name}.zh.srt`,
      video_path: `${tube}/${name}.m4a`,
    });
  const jobs = [done(50, "Kept"), done(51, "Output gone"), done(52, "All gone")];
  const missing = [`${tube}/Output gone.zh.srt`, `${tube}/All gone.en.srt`, `${tube}/All gone.zh.srt`];
  const rows = fileRows(
    libraryItems([], jobs, MEDIA, {}, missing, "2026-12-08 10:00:00.000"),
    new Map(jobs.map((job) => [job.id, job])),
  );
  assert.deepEqual(states(rows), { "Kept.en.srt": "done", "Output gone.en.srt": "notQueued" });
});

test("a translation that finished after the scan reads done, though the scan found no file for it", () => {
  const tube = "/media/YouTube Playlist Downloads/AI";
  const scannedAt = "2026-12-08 10:00:00.000";
  const finished = (id: number, name: string, updatedAt: string) =>
    makeJob({
      id,
      status: "done",
      task_id: 1,
      srt_path: `${tube}/${name}.en.srt`,
      output_path: `${tube}/${name}.zh.srt`,
      video_path: `${tube}/${name}.m4a`,
      updated_at: updatedAt,
    });
  const jobs = [finished(60, "Finished since", "2026-12-08 10:00:05"), finished(61, "Deleted", "2026-12-08 09:59:00")];
  const missing = [`${tube}/Finished since.zh.srt`, `${tube}/Deleted.zh.srt`];
  const rows = fileRows(
    libraryItems([], jobs, MEDIA, {}, missing, scannedAt),
    new Map(jobs.map((job) => [job.id, job])),
  );
  assert.deepEqual(states(rows), { "Finished since.en.srt": "done", "Deleted.en.srt": "notQueued" });
});

test("a failed job whose subtitle is gone has no row; one that reads its subtitle from the video keeps its row", () => {
  const dir = "/media/Shows";
  const failed = (id: number, name: string, sourceTrack: number | null) =>
    makeJob({
      id,
      status: "error",
      task_id: 1,
      srt_path: `${dir}/${name}.kor.srt`,
      output_path: `${dir}/${name}.chi.srt`,
      source_track: sourceTrack,
    });
  const jobs = [failed(70, "Deleted", null), failed(71, "From track", 2)];
  const missing = [`${dir}/Deleted.kor.srt`, `${dir}/From track.kor.srt`];
  const rows = fileRows(
    libraryItems([], jobs, MEDIA, {}, missing, "2026-12-08 10:00:00.000"),
    new Map(jobs.map((job) => [job.id, job])),
  );
  assert.deepEqual(Object.keys(states(rows)), ["From track.kor.srt"]);
});
