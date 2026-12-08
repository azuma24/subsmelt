import test from "node:test";
import assert from "node:assert/strict";
import { renderPage, type QuerySeed } from "../../test-render";
import type { JobPreview } from "../../types";
import { PreviewOverlay } from "./PreviewOverlay";

const analysis = [
  "### 🎬 Context",
  "A space-opera serial; keep the general's title formal.",
  "",
  "### 📝 Plot Summary",
  "Scene 1: the hero lands on the platform.",
  "Scene 2: the duel begins.",
  "",
  "### 📚 Glossary",
  "- General: 將軍",
].join("\n");

const preview: JobPreview = {
  targetLang: "Traditional Chinese",
  srtPath: "/media/Show/Episode 01.en.srt",
  outputPath: "/media/Show/Episode 01.zh-TW.srt",
  analysis,
  totalLines: 2,
  lines: [
    { index: 1, original: "Hello there.", translated: "你好啊。", start: 1000, end: 3000 },
    { index: 2, original: "General Kenobi.", translated: "肯諾比將軍。", start: 4000, end: 6000 },
  ],
};

const seed: QuerySeed = [[["job-preview", 7], preview]];

test("the analysis opens collapsed to a heading and a one-line teaser, with the cues visible", () => {
  const page = renderPage(
    <PreviewOverlay jobId={7} previewSearch="" setPreviewSearch={() => {}} onClose={() => {}} />,
    seed,
  );

  assert.match(page.html, /aria-expanded="false"/);
  assert.ok(
    page.buttons.includes(
      "Context / Plot Summary / Glossary Show A space-opera serial; keep the general's title formal.",
    ),
  );
  assert.ok(!page.text.includes("Scene 1"), "plot body stays hidden until expanded");
  assert.ok(!page.buttons.includes("Copy plot summary"), "copy actions live inside the expanded body");
  assert.ok(page.text.includes("Hello there."));
  assert.ok(page.text.includes("肯諾比將軍。"));
});

test("a flagged line names each quality issue with its numbers, and the line's editor is described by them", () => {
  const flagged: JobPreview = {
    ...preview,
    analysis: "",
    lines: [
      {
        ...preview.lines[0],
        flags: [
          { index: 1, kind: "cps", value: 27.36, limit: 20 },
          { index: 1, kind: "overlap", value: 400, limit: 0 },
        ],
      },
      {
        ...preview.lines[1],
        flags: [
          { index: 2, kind: "long_line", value: 51, limit: 42 },
          { index: 2, kind: "short", value: 500, limit: 800 },
        ],
      },
      { index: 3, original: "Unflagged.", translated: "Sans souci.", start: 7000, end: 9000, flags: [] },
    ],
  };
  const page = renderPage(
    <PreviewOverlay jobId={7} previewSearch="" setPreviewSearch={() => {}} onClose={() => {}} />,
    [[["job-preview", 7], flagged]],
  );

  assert.match(page.text, /你好啊。 Too fast · 27\.4 cps \(max 20\) Overlaps next by 0\.4 s/);
  assert.match(page.text, /肯諾比將軍。 Line 51 characters \(max 42\) Too short · 0\.5 s \(min 0\.8 s\)/);
  const lists = Array.from(page.html.matchAll(/<ul id="([^"]+)" aria-label="Quality issues"/g), (match) => match[1]);
  assert.equal(lists.length, 2, "the line without flags shows no chips");
  for (const id of lists) assert.match(page.html, new RegExp(`aria-describedby="${id}"`));
});
