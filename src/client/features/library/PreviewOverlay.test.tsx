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

test("a line the review flagged shows its note after the quality chips, and only flagged lines can be filtered", () => {
  const reviewed: JobPreview = {
    ...preview,
    analysis: "",
    lines: [
      { ...preview.lines[0], flags: [{ index: 1, kind: "cps", value: 27.36, limit: 20 }] },
      preview.lines[1],
      { index: 3, original: "Unflagged.", translated: "Sans souci.", start: 7000, end: 9000 },
    ],
    review: {
      outcome: { status: "reviewed", mode: "fix" },
      flags: [
        {
          index: 1,
          issue: "meaning",
          note: "Greets, not asks.",
          suggestion: "你好。",
          translation: "你好啊？",
          applied: true,
          dismissed: false,
        },
        {
          index: 2,
          issue: "name_or_number",
          note: "Kenobi is a name.",
          suggestion: "肯諾比將軍！",
          translation: "肯諾比將軍。",
          applied: false,
          dismissed: false,
        },
      ],
    },
  };
  const page = renderPage(
    <PreviewOverlay jobId={7} previewSearch="" setPreviewSearch={() => {}} onClose={() => {}} />,
    [[["job-preview", 7], reviewed]],
  );

  assert.match(
    page.text,
    /你好啊。 Too fast · 27\.4 cps \(max 20\) Meaning error Greets, not asks\. Corrected Before: 你好啊？/,
  );
  assert.match(
    page.text,
    /肯諾比將軍。 Wrong name or number Kenobi is a name\. Suggestion: 肯諾比將軍！ Apply to line 2/,
  );
  assert.match(page.text, /Unflagged\. Sans souci\.(?! Wrong| Meaning)/);
  const [qualityList] = Array.from(
    page.html.matchAll(/<ul id="([^"]+)" aria-label="Quality issues"/g),
    (match) => match[1],
  );
  const notes = Array.from(page.html.matchAll(/<div id="([^"]+)" class="min-w-0 flex-1/g), (match) => match[1]);
  assert.equal(notes.length, 2);
  assert.match(page.html, new RegExp(`aria-describedby="${qualityList} ${notes[0]}"`));
  assert.match(page.html, new RegExp(`aria-describedby="${notes[1]}"`));
  assert.ok(page.buttons.includes("Show only 2 flagged lines"), "a review flag and a quality flag each count");
  assert.ok(
    !renderPage(
      <PreviewOverlay jobId={7} previewSearch="" setPreviewSearch={() => {}} onClose={() => {}} />,
      seed,
    ).buttons.some(flaggedFilter),
    "a preview without flags offers no such filter",
  );
});

const flaggedFilter = (button: string) => /^Show only \d+ flagged lines?$/.test(button);

test("the flagged filter covers quality flags with no review, and counts the lines it shows", () => {
  const timed: JobPreview = {
    ...preview,
    analysis: "",
    lines: [preview.lines[0], { ...preview.lines[1], flags: [{ index: 2, kind: "short", value: 500, limit: 833 }] }],
  };
  const page = renderPage(
    <PreviewOverlay jobId={7} previewSearch="" setPreviewSearch={() => {}} onClose={() => {}} />,
    [[["job-preview", 7], timed]],
  );
  assert.ok(page.buttons.includes("Show only 1 flagged line"));
});

test("a flagged line whose text changed since the review offers no Apply", () => {
  const changed: JobPreview = {
    ...preview,
    analysis: "",
    lines: [preview.lines[0], { ...preview.lines[1], translated: "肯諾比將軍，你好。" }],
    review: {
      outcome: { status: "reviewed", mode: "flag" },
      flags: [
        {
          index: 2,
          issue: "name_or_number",
          note: "Kenobi is a name.",
          suggestion: "肯諾比將軍！",
          translation: "肯諾比將軍。",
          applied: false,
          dismissed: false,
        },
      ],
    },
  };
  const page = renderPage(
    <PreviewOverlay jobId={7} previewSearch="" setPreviewSearch={() => {}} onClose={() => {}} />,
    [[["job-preview", 7], changed]],
  );

  assert.match(page.text, /Suggestion: 肯諾比將軍！ This line changed since the review\./);
  assert.ok(!page.buttons.some((button) => button.startsWith("Apply")));
});

const kenobi = (index: number, dismissed = false) => ({
  index,
  issue: "name_or_number" as const,
  note: "Kenobi is a name.",
  suggestion: `肯諾比將軍${index}！`,
  translation: preview.lines[index - 1].translated,
  applied: false,
  dismissed,
});

const withFlags = (...flags: ReturnType<typeof kenobi>[]): JobPreview => ({
  ...preview,
  analysis: "",
  review: { outcome: { status: "reviewed", mode: "flag" }, flags },
});

const overlay = (data: JobPreview) =>
  renderPage(<PreviewOverlay jobId={7} previewSearch="" setPreviewSearch={() => {}} onClose={() => {}} />, [
    [["job-preview", 7], data],
  ]);

test("Apply all is offered once two suggestions are on offer, and counts them", () => {
  assert.ok(overlay(withFlags(kenobi(1), kenobi(2))).buttons.includes("Apply all (2)"));
  assert.ok(
    !overlay(withFlags(kenobi(1))).buttons.some((button) => button.startsWith("Apply all")),
    "one suggestion keeps its own Apply only",
  );
});

test("a flag dismissed before the preview opened counts toward nothing, and still shows as a muted note with Undo", () => {
  const page = overlay(withFlags(kenobi(1), kenobi(2, true)));
  assert.equal(page.text.split("Kenobi is a name.").length, 2, "only line 1 keeps its note");
  assert.ok(!page.buttons.some((button) => button.startsWith("Apply all")));
  assert.ok(page.buttons.includes("Dismiss the flag on line 1"));
  assert.ok(!page.buttons.includes("Dismiss the flag on line 2"));
  assert.ok(page.buttons.includes("Undo the dismissal on line 2"), "the dismissal can still be taken back");
});

test("a file whose only flag was dismissed earlier offers no flags filter, and keeps the Undo", () => {
  const page = overlay(withFlags(kenobi(1, true)));
  assert.ok(!page.buttons.some(flaggedFilter));
  assert.ok(page.buttons.includes("Undo the dismissal on line 1"));
});
