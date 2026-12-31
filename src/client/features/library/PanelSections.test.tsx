import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import type { ScannedFile } from "../../types";
import { makeJob, makeTaskStatus } from "../../test-fixtures";
import { SubtitleLanguages, TranscribeBlock } from "./PanelSections";

test("Library shows live text only while the selected video is transcribing", () => {
  const liveSegment = { start: 4, end: 6, text: "Here we go" };
  const block = (stage: "transcribing" | "cancelled") =>
    renderPage(
      <TranscribeBlock
        enabled
        onCancel={() => {}}
        onTranscribe={() => {}}
        progress={{ stage, postAction: "transcribe_only", liveSegment }}
      />,
    ).text;
  assert.match(block("transcribing"), /Live transcript 00:00:04 Here we go/);
  assert.doesNotMatch(block("cancelled"), /Live transcript|Here we go/);
});

const file: ScannedFile = {
  videoPath: "/media/Movies/Arrival.mkv",
  videoName: "Arrival.mkv",
  videoMtime: 1,
  subtitles: [
    {
      srtPath: "/media/Movies/Arrival.en.srt",
      srtName: "Arrival.en.srt",
      tasks: [makeTaskStatus({ taskId: 1, targetLang: "Traditional Chinese", langCode: "chi", status: "done" })],
    },
  ],
};
test("the panel keeps its Translate to… form closed until asked", () => {
  const page = renderPage(
    <SubtitleLanguages subtitle={file.subtitles[0]} jobsById={new Map()} showName onPreview={() => {}} />,
    [[["tasks"], []]],
  );
  assert.ok(page.buttons.includes("Translate to…"));
  assert.ok(!page.buttons.includes("Translate"));
});

test("each language offers its usual next step, the rest behind its menu", () => {
  const languages = [
    ["Traditional Chinese", "chi", "new", null],
    ["Japanese", "jpn", "pending", 1],
    ["Korean", "kor", "pending", 2],
    ["French", "fre", "translating", 3],
    ["German", "ger", "done", 4],
    ["Spanish", "spa", "error", 5],
  ] as const;
  const jobs = new Map(
    [
      makeJob({ id: 1, status: "pending" }),
      makeJob({ id: 2, status: "pending", priority: 1 }),
      makeJob({ id: 3, status: "translating" }),
      makeJob({ id: 4, status: "done" }),
      makeJob({ id: 5, status: "error", error: "timeout" }),
    ].map((job) => [job.id, job]),
  );
  const page = renderPage(
    <SubtitleLanguages
      subtitle={{
        ...file.subtitles[0],
        tasks: languages.map(([targetLang, langCode, status, jobId], i) =>
          makeTaskStatus({ taskId: i + 1, targetLang, langCode, status, jobId }),
        ),
      }}
      jobsById={jobs}
      showName={false}
      onPreview={() => {}}
    />,
    [[["tasks"], []]],
  );
  const rows = page.html
    .split("<li")
    .slice(1)
    .map((row) => renderedButtons(row.split("</li>")[0]));
  assert.deepEqual(rows, [
    ["Translate"],
    ["Run next", "Row actions"],
    ["Move back", "Row actions"],
    ["Cancel", "Row actions"],
    ["Preview", "Row actions"],
    ["Row actions"],
  ]);
});

const renderedButtons = (html: string) =>
  Array.from(html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g), ([, attrs, inner]) =>
    (attrs.match(/aria-label="([^"]+)"/)?.[1] ?? inner.replace(/<[^>]+>/g, "")).trim(),
  );
