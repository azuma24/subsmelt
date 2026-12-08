import test from "node:test";
import assert from "node:assert/strict";
import type { JobReview, ReviewFlag, ReviewIssue, ReviewOutcome } from "../../../shared/review";
import { type Bundle, createI18n } from "../../i18n";
import en from "../../locales/en/translation.json";
import { renderPage, SeededError, type QuerySeed } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import type { JobPreview } from "../../types";
import { ReviewSection, reviewSummary } from "./ReviewSection";

const t = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } }).t;

const flagged = { status: "reviewed", mode: "flag" } as const satisfies ReviewOutcome;
const fixed = { status: "reviewed", mode: "fix" } as const satisfies ReviewOutcome;

const job = (outcome: ReviewOutcome | null) =>
  makeJob({
    id: 7,
    status: "done",
    srt_path: "/media/Serenity/Episode 1.en.srt",
    output_path: "/media/Serenity/Episode 1.fr.srt",
    review_pass: outcome && JSON.stringify(outcome),
  });

const flag = (index: number, issue: ReviewIssue, applied = false): ReviewFlag => ({
  index,
  issue,
  note: `Line ${index} says something else.`,
  suggestion: `Suggestion ${index}`,
  translation: `Ligne ${index}`,
  applied,
});

const preview = (review?: JobReview): JobPreview => ({
  targetLang: "French",
  srtPath: "/media/Serenity/Episode 1.en.srt",
  outputPath: "/media/Serenity/Episode 1.fr.srt",
  totalLines: 3,
  lines: [],
  ...(review && { review }),
});

const seeded = (review?: JobReview): QuerySeed => [[["job-preview", 7], preview(review)]];

const render = (outcome: ReviewOutcome | null, seed: QuerySeed = []) =>
  renderPage(<ReviewSection job={job(outcome)} />, seed);

test("a job whose last run did not review shows no review section", () => {
  assert.equal(render(null, seeded()).text, "");
});

test("a skipped review says why, and that the translation stays as it is", () => {
  const page = render({ status: "skipped", reason: "no_answer" });
  assert.equal(
    page.text,
    "Translation review Review skipped: the LLM gave no usable answer, so the translation stays as it is.",
  );
});

test("a review skipped because the LLM was unreachable or the window too small says which", () => {
  assert.match(
    render({ status: "skipped", reason: "unreachable" }).text,
    /Review skipped: the LLM could not be reached, so the translation stays as it is\.$/,
  );
  assert.match(
    render({ status: "skipped", reason: "too_long" }).text,
    /does not fit the model's context window, so the translation stays as it is\. Load the model with a larger context/,
  );
});

test("a review that left part of the file unchecked says how many lines and why, after what it found", () => {
  const partial = { ...fixed, gap: { lines: 40, of: 300, reason: "no_answer" } } as const satisfies ReviewOutcome;
  const page = render(partial, seeded({ outcome: partial, flags: [flag(1, "omission", true)] }));
  assert.match(
    page.text,
    /1 was corrected\. Lines not reviewed: 40 of 300\. The LLM gave no usable answer for that part of the file, so those lines stay as translated\.$/,
  );
});

test("a review that ran out of time says how many lines it did not reach", () => {
  const partial = { ...fixed, gap: { lines: 260, of: 300, reason: "out_of_time" } } as const satisfies ReviewOutcome;
  const page = render(partial, seeded({ outcome: partial, flags: [flag(1, "omission", true)] }));
  assert.match(
    page.text,
    /Lines not reviewed: 260 of 300\. The review ran out of time before it reached them, so those lines stay as translated\.$/,
  );
  assert.match(
    render({ status: "skipped", reason: "out_of_time" }).text,
    /Review skipped: it ran out of time before it checked a line, so the translation stays as it is\.$/,
  );
});

test("while the review loads, the section is busy and counts nothing yet", () => {
  const page = render(flagged);
  assert.match(page.html, /aria-busy="true"/);
  assert.equal(page.text, "Translation review Reading the review…");
});

test("a review that could not be read says so and offers Retry", () => {
  const page = render(flagged, [[["job-preview", 7], new SeededError("HTTP 500")]]);
  assert.match(page.text, /Could not read the review for this file\./);
  assert.deepEqual(page.buttons, ["Retry"]);
});

test("a review without flags says it found no meaning errors", () => {
  const page = render(flagged, seeded({ outcome: flagged, flags: [] }));
  assert.equal(page.text, "Translation review Review found no meaning errors");
});

test("a flagging review counts its flags by issue and points to Apply in the preview", () => {
  const flags = [flag(2, "name_or_number"), flag(4, "meaning"), flag(9, "meaning"), flag(12, "untranslated")];
  const page = render(flagged, seeded({ outcome: flagged, flags }));
  const chips = Array.from(page.html.matchAll(/<li[^>]*>([^<]+)<\/li>/g), (match) => match[1]);
  assert.deepEqual(chips, ["2 meaning errors", "1 wrong name or number", "1 in the wrong language"]);
  assert.match(
    page.text,
    /Review flagged 4 lines\. The preview shows why each was flagged and offers any suggestion with Apply\.$/,
  );
});

test("a fixing review says how many lines it corrected and how many still need a look", () => {
  const flags = [flag(1, "omission", true), flag(3, "addition", true), flag(5, "other")];
  const page = render(fixed, seeded({ outcome: fixed, flags }));
  assert.match(page.text, /1 leaves meaning out 1 adds meaning 1 other issue/);
  assert.match(page.text, /Review flagged 3 lines\. 2 were corrected\. 1 still needs a look in the preview\.$/);
});

test("the summary counts only what each mode's lines still need", () => {
  const one = [flag(1, "meaning")];
  assert.equal(
    reviewSummary(t, "flag", one),
    "Review flagged 1 line. The preview shows why it was flagged and offers any suggestion with Apply.",
  );
  assert.equal(
    reviewSummary(t, "flag", [flag(1, "meaning", true), flag(2, "meaning")]),
    "Review flagged 2 lines. 1 now holds its suggestion. The preview shows why it was flagged and offers any suggestion with Apply.",
  );
  assert.equal(reviewSummary(t, "fix", [flag(1, "meaning", true)]), "Review flagged 1 line. 1 was corrected.");
  assert.equal(
    reviewSummary(t, "fix", [flag(1, "meaning"), flag(2, "omission")]),
    "Review flagged 2 lines. 2 still need a look in the preview.",
  );
});

test("a preview that holds no review, as after a rerun began, hides the section", () => {
  assert.equal(render(flagged, seeded()).text, "");
});
