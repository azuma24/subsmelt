import test from "node:test";
import assert from "node:assert/strict";
import { useTranslation } from "../../i18n";
import { renderPage } from "../../test-render";
import type { ScannedFile, TaskStatus } from "../../types";
import { makeTaskStatus } from "../../test-fixtures";
import {
  ScanConfirmModal,
  countScanSubtitles,
  countUntargetedSubtitles,
  summarizeScanFolders,
  type ScanPlan,
} from "./ScanConfirmModal";

const target: TaskStatus = makeTaskStatus({
  taskId: 1,
  targetLang: "Traditional Chinese",
  langCode: "chi",
  status: "new",
});

function subtitle(srtPath: string, tasks: TaskStatus[] = [target]): ScannedFile["subtitles"][number] {
  return { srtPath, srtName: srtPath.split("/").pop() || "", tasks };
}

const files: ScannedFile[] = [
  {
    videoPath: "/media/Show/Season1/Episode 01.mkv",
    videoName: "Episode 01.mkv",
    videoMtime: 1,
    subtitles: [
      subtitle("/media/Show/Season1/Episode 01.en.srt"),
      subtitle("/media/Show/Season1/Episode 01.ja.srt"),
      subtitle("/media/Show/Season1/Episode 01.forced.srt", []),
    ],
  },
  { videoPath: null, videoName: null, videoMtime: null, subtitles: [subtitle("/media/Docs/Lecture.en.srt")] },
];

test("folder counts follow subtitles a target applies to, not videos or untargeted subtitles, and add up to the summary count", () => {
  assert.deepEqual(summarizeScanFolders(files, "/media"), [
    { name: "Show/Season1", count: 2 },
    { name: "Docs", count: 1 },
  ]);
  assert.equal(countScanSubtitles(files), 3);
  assert.equal(countUntargetedSubtitles(files), 1);
});

function Modal({ plan }: { plan: ScanPlan }) {
  const { t } = useTranslation();
  return <ScanConfirmModal scanPlan={plan} onClose={() => {}} onConfirm={() => {}} t={t} />;
}

const topFolders = summarizeScanFolders(files, "/media");

test("partial preview warns with escaped errors and does not claim the scan found everything", () => {
  const page = renderPage(
    <Modal
      plan={{
        files: [],
        newJobs: 0,
        topFolders: [],
        complete: false,
        errors: [{ path: "/media/<bad>", message: "permission denied" }],
      }}
    />,
  );
  assert.ok(page.text.includes("Scan incomplete"));
  assert.ok(page.text.includes("permission denied"));
  assert.ok(page.html.includes("&lt;bad&gt;"));
  assert.ok(!page.text.includes("every one already has"));
});

test("with new jobs the modal offers Proceed and pluralized folder counts", () => {
  const page = renderPage(<Modal plan={{ files, newJobs: 2, topFolders }} />);

  assert.ok(page.text.includes("Found 3 subtitle files. 2 new jobs will be created."));
  assert.ok(page.text.includes("Season1 (2 subtitles), Docs (1 subtitle)"));
  assert.deepEqual(page.buttons.slice(1), ["Cancel", "Proceed"]);
});

test("with nothing to queue the modal says so and makes Close the primary action", () => {
  const page = renderPage(<Modal plan={{ files, newJobs: 0, topFolders }} />);

  assert.ok(
    page.text.includes(
      "Found 3 subtitle files, and every one already has a job or a finished output. Nothing new will be queued.",
    ),
  );
  assert.ok(!page.text.includes("0 new jobs"));
  assert.deepEqual(page.buttons.slice(1), ["Scan anyway", "Close"]);
});

test("subtitles with no applicable translation target are counted and point to Translations instead of reporting zero", () => {
  const untargeted: ScannedFile[] = [
    {
      videoPath: "/media/Show/Episode 01.mkv",
      videoName: "Episode 01.mkv",
      videoMtime: 1,
      subtitles: [subtitle("/media/Show/Episode 01.en.srt", []), subtitle("/media/Show/Episode 01.ja.srt", [])],
    },
    { videoPath: "/media/Show/Episode 02.mkv", videoName: "Episode 02.mkv", videoMtime: 1, subtitles: [] },
    { videoPath: null, videoName: null, videoMtime: null, subtitles: [subtitle("/media/Docs/Lecture.en.srt", [])] },
  ];
  const page = renderPage(
    <Modal plan={{ files: untargeted, newJobs: 0, topFolders: summarizeScanFolders(untargeted, "/media") }} />,
  );

  assert.ok(
    page.text.includes(
      "Found 3 subtitle files, but no translation target applies to any of them. Add or enable one in Translations.",
    ),
  );
  assert.ok(!page.text.includes("Found 0"));
  assert.deepEqual(page.buttons.slice(1), ["Scan anyway", "Close"]);
});

test("an embedded import remains actionable when no translation jobs exist yet", () => {
  const planned: ScannedFile[] = [
    {
      videoPath: "/media/Shows/Import.mkv",
      videoName: "Import.mkv",
      videoMtime: 1,
      subtitles: [],
      intake: { action: "embedded", language: "en", track: 2 },
    },
    {
      videoPath: "/media/Shows/Review.mkv",
      videoName: "Review.mkv",
      videoMtime: 1,
      subtitles: [],
      intake: { action: "forced_only", language: "en" },
    },
  ];
  const page = renderPage(<Modal plan={{ files: planned, newJobs: 0, topFolders: [] }} />);

  assert.ok(page.text.includes("Import embedded track 2"));
  assert.ok(page.text.includes("Only forced captions found"));
  assert.deepEqual(page.buttons.slice(1), ["Cancel", "Proceed"]);
});

test("a fallback source says which subtitle stands in for the missing language", () => {
  const planned: ScannedFile[] = [
    {
      videoPath: "/media/Movies/Movie.mkv",
      videoName: "Movie.mkv",
      videoMtime: 1,
      subtitles: [],
      intake: { action: "sidecar", language: "en", file: "Movie.ja.srt", fallbackLanguage: "ja" },
    },
    {
      videoPath: "/media/Movies/Film.mkv",
      videoName: "Film.mkv",
      videoMtime: 1,
      subtitles: [],
      intake: { action: "embedded", language: "en", track: 1, fallbackLanguage: "und" },
    },
  ];
  const page = renderPage(<Modal plan={{ files: planned, newJobs: 0, topFolders: [] }} />);

  assert.ok(page.text.includes("Using Movie.ja.srt — no English subtitle (fallback)"), page.text);
  assert.ok(page.text.includes("Import embedded track 1 (unlabelled) — no English subtitle (fallback)"), page.text);
});

test("folders of the same name in different shows count apart, and the media root is named as such", () => {
  const shows: ScannedFile[] = [
    "/media/Show A/Season 1/A one.srt",
    "/media/Show A/Season 1/A two.srt",
    "/media/Show B/Season 1/B one.srt",
    "/media/Root talk.srt",
  ].map((srtPath) => ({ videoPath: null, videoName: null, videoMtime: null, subtitles: [subtitle(srtPath)] }));
  const plan = { files: shows, newJobs: 4, topFolders: summarizeScanFolders(shows, "/media/") };
  assert.deepEqual(plan.topFolders, [
    { name: "Show A/Season 1", count: 2 },
    { name: "Show B/Season 1", count: 1 },
    { name: "", count: 1 },
  ]);
  const page = renderPage(<Modal plan={plan} />);
  assert.ok(page.text.includes("Media folder (1 subtitle)"), page.text);
  assert.ok(!page.text.includes("media (1 subtitle)"));
});

test("tracks inside videos are listed with what the scan does with them, and unread videos are counted", () => {
  const video = { videoPath: "/media/Serenity.mkv", videoName: "Serenity.mkv", videoMtime: 1, subtitles: [] };
  const tracks = { extract: ["Serenity.chi.srt"], source: null };
  const source = { extract: [], source: { file: "Anchor.eng.srt", newTasks: [1] } };
  const page = renderPage(
    <Modal
      plan={{
        files: [
          { ...video, tracks },
          { ...video, videoPath: "/media/Anchor.mkv", videoName: "Anchor.mkv", tracks: source },
        ],
        newJobs: 1,
        uncheckedVideos: 2,
        topFolders: [],
      }}
    />,
  );
  assert.match(page.text, /Serenity\.mkv Extract Serenity\.chi\.srt/);
  assert.match(page.text, /Anchor\.mkv Translate from a subtitle inside the video, saved as Anchor\.eng\.srt/);
  assert.match(page.text, /2 videos have not been checked for subtitles inside them/);
  assert.ok(page.buttons.includes("Proceed"));
});
