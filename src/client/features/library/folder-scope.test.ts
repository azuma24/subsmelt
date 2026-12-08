import test from "node:test";
import assert from "node:assert/strict";
import type { ScannedFile } from "../../types";
import { makeJob, makeTaskStatus } from "../../test-fixtures";
import { buildFolderTree, type TreeNode } from "../whisper/folderTree";
import { fileRows } from "./file-rows";
import { folderInScope, folderStats, folderTrail, statsFor } from "./folder-scope";
import { libraryItems } from "./library-model";

test("a folder includes its subfolders, but not folders that merely share a prefix", () => {
  assert.equal(folderInScope("AnKor", "AnKor"), true);
  assert.equal(folderInScope("AnKor/Tutorials", "AnKor"), true);
  assert.equal(folderInScope("AnKor Extras", "AnKor"), false);
  assert.equal(folderInScope("Movies", "AnKor"), false);
  assert.equal(folderInScope("anything", ""), true);
});

test("a real folder named all only matches that subtree", () => {
  assert.equal(folderInScope("all", "all"), true);
  assert.equal(folderInScope("all/subfolder", "all"), true);
  assert.equal(folderInScope("all-other", "all"), false);
  assert.equal(folderInScope("sibling", "all"), false);
});

test("a breadcrumb trail lists each ancestor", () => {
  assert.deepEqual(folderTrail("AnKor/Tutorials/2024"), ["AnKor", "AnKor/Tutorials", "AnKor/Tutorials/2024"]);
  assert.deepEqual(folderTrail(""), []);
});

const MEDIA = "/media";
const files: ScannedFile[] = [
  { videoPath: "/media/AnKor/Tutorials/Wiring.mkv", videoName: "Wiring.mkv", videoMtime: 1, subtitles: [] },
  {
    videoPath: "/media/AnKor/Shorts/Clip.mkv",
    videoName: "Clip.mkv",
    videoMtime: 1,
    subtitles: [
      {
        srtPath: "/media/AnKor/Shorts/Clip.en.srt",
        srtName: "Clip.en.srt",
        tasks: [makeTaskStatus({ taskId: 1, targetLang: "French", langCode: "fr", status: "error", jobId: 1 })],
      },
    ],
  },
  {
    videoPath: null,
    videoName: null,
    videoMtime: null,
    subtitles: [{ srtPath: "/media/AnKor/Shorts/Extras/Notes.srt", srtName: "Notes.srt", tasks: [] }],
  },
  { videoPath: "/media/Intro.mkv", videoName: "Intro.mkv", videoMtime: 1, subtitles: [] },
];
const upload = makeJob({ id: 2, status: "done", srt_path: "/uploads/Talk.srt" });
const jobs = [makeJob({ id: 1, status: "error" }), upload];
const rows = fileRows(libraryItems(files, jobs, MEDIA), new Map(jobs.map((job) => [job.id, job])));

test("folder stats count each file once in every folder above it, with its videos and failed files", () => {
  const stats = folderStats(rows);
  assert.deepEqual(statsFor(stats, "AnKor"), { files: 3, videos: 2, errors: 1 });
  assert.deepEqual(statsFor(stats, "AnKor/Shorts"), { files: 2, videos: 1, errors: 1 });
  assert.deepEqual(statsFor(stats, "AnKor/Tutorials"), { files: 1, videos: 1, errors: 0 });
  assert.deepEqual(statsFor(stats, "Movies"), { files: 0, videos: 0, errors: 0 });
});

test("the whole library counts every row, a file outside the media folder included, as the list shows them", () => {
  assert.deepEqual(statsFor(folderStats(rows), ""), { files: 5, videos: 3, errors: 1 });
  assert.equal(rows.length, 5);
});

test("a folder's video count is the count Transcribe shows beside the same folder", () => {
  const stats = folderStats(rows);
  const tree = buildFolderTree(
    files.filter((file) => file.videoPath),
    "name",
    "asc",
    MEDIA,
  );
  const visit = (node: TreeNode) => {
    assert.equal(statsFor(stats, node.path).videos, node.allPaths.length, node.path || "(root)");
    node.children.forEach(visit);
  };
  visit(tree);
});
