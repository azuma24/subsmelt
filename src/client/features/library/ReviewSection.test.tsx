import test from "node:test";
import assert from "node:assert/strict";
import type { JobReview, JobReviewFlag, ReviewIssue, ReviewOutcome } from "../../../shared/review";
import { type Bundle, createI18n } from "../../i18n";
import en from "../../locales/en/translation.json";
import { renderPage, SeededError, type QuerySeed } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import type { Job, JobPreview } from "../../types";
import { ReviewSection, reviewSummary } from "./ReviewSection";

const t = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } }).t;

const flagged = { status: "reviewed", mode: "flag" } as const satisfies ReviewOutcome;
const fixed = { status: "reviewed", mode: "fix" } as const satisfies ReviewOutcome;

const job = (outcome: ReviewOutcome | null, extra: Partial<Job> = {}) =>
  makeJob({
    id: 7,
    status: "done",
    srt_path: "/media/Serenity/Episode 1.en.srt",
    output_path: "/media/Serenity/Episode 1.fr.srt",
    review_pass: outcome && JSON.stringify(outcome),
    ...extra,
  });

const flag = (index: number, issue: ReviewIssue, applied = false, dismissed = false): JobReviewFlag => ({
  index,
  issue,
  note: `Line ${index} says something else.`,
  suggestion: `Suggestion ${index}`,
  translation: `Ligne ${index}`,
  applied,
  dismissed,
});

const OFF_NOTE =
  "Translation review is off in Settings, so this runs in Flag mode: it marks lines and changes nothing in the file.";

const preview = (review?: JobReview): JobPreview => ({
  targetLang: "French",
  srtPath: "/media/Serenity/Episode 1.en.srt",
  outputPath: "/media/Serenity/Episode 1.fr.srt",
  totalLines: 3,
  lines: [],
  ...(review && { review }),
});

const seeded = (review?: JobReview): QuerySeed => [[["job-preview", 7], preview(review)]];

const SETTINGS_OFF = [["settings"], { review_pass: "off" }] as const;

/** Renders with the settings loaded, the review off, unless the seed says otherwise. */
const render = (outcome: ReviewOutcome | null, seed: QuerySeed = [], extra: Partial<Job> = {}) =>
  renderPage(<ReviewSection job={job(outcome, extra)} />, [SETTINGS_OFF, ...seed]);

test("a finished translation its run did not review offers Review now, in flag mode while the setting is off", () => {
  const page = render(null, seeded());
  assert.equal(page.text, `Translation review This translation has not been reviewed. ${OFF_NOTE} Review now`);
  assert.deepEqual(page.buttons, ["Review now"]);
});

test("Review now says it writes corrections when the setting is flag and fix", () => {
  const page = render(null, [...seeded(), [["settings"], { review_pass: "fix" }]]);
  assert.match(page.text, /Flag and fix mode: it also writes each correction it can make into the file\. Review now$/);
});

test("until the settings have loaded, Review now names no mode and its button cannot be used", () => {
  const page = renderPage(<ReviewSection job={job(null)} />, seeded());
  assert.equal(
    page.text,
    "Translation review This translation has not been reviewed. Reading the review mode from Settings… Review now",
  );
  assert.match(page.html, /<button\b[^>]*\sdisabled=""[^>]*>Review now<\/button>/);
});

test("settings that failed to load offer Retry in place of Review now", () => {
  const page = renderPage(<ReviewSection job={job(null)} />, [
    ...seeded(),
    [["settings"], new SeededError("HTTP 500")],
  ]);
  assert.equal(
    page.text,
    "Translation review This translation has not been reviewed. Could not read the review mode from Settings, so a review cannot start. Retry",
  );
  assert.deepEqual(page.buttons, ["Retry"]);
});

test("no review is offered for a job still running, or for an output the review cannot read", () => {
  assert.equal(render(null, seeded(), { status: "translating" }).text, "");
  assert.equal(render(null, seeded(), { output_path: "/media/Serenity/Episode 1.fr.txt" }).text, "");
});

test("a review waiting in the queue, or running, says so above the earlier findings, with Cancel", () => {
  const earlier = seeded({ outcome: flagged, flags: [flag(2, "meaning")] });
  const waiting = render(flagged, earlier, { requested_review: "flag", review_state: "queued" });
  assert.equal(
    waiting.text,
    "Translation review 1 meaning error Review flagged 1 line. The preview shows why it was flagged and offers any suggestion with Apply. Review queued Waiting in the queue to review this translation. Cancel review",
  );
  assert.deepEqual(waiting.buttons, ["Cancel review"]);
  const running = render(flagged, earlier, { requested_review: "flag", review_state: "running" });
  assert.match(
    running.text,
    /Review flagged 1 line\..* Reviewing translation… Reviewing this translation now\. The earlier findings stay until it finishes\. Cancel review$/,
  );
});

test("a first review that waits says so with Cancel, and offers no second Review now", () => {
  const page = render(null, seeded(), { requested_review: "flag", review_state: "queued" });
  assert.equal(
    page.text,
    "Translation review Review queued Waiting in the queue to review this translation. Cancel review",
  );
});

test("findings a later review could not replace say why, that they are the earlier ones, and offer Review again", () => {
  const kept = { ...flagged, retry: "source_changed" } as const satisfies ReviewOutcome;
  const page = render(kept, seeded({ outcome: kept, flags: [flag(2, "meaning")] }));
  assert.match(
    page.text,
    /Review flagged 1 line\..* Review skipped: the source subtitle changed since this translation, so their lines no longer match\. The translation stays as it is\. Re-translate the file to review it against the new source\. The findings here are from the earlier review\./,
  );
  assert.deepEqual(page.buttons, ["Review again"]);
});

test("a skipped review says why, and that the translation stays as it is, and offers Review again", () => {
  const page = render({ status: "skipped", reason: "no_answer" });
  assert.equal(
    page.text,
    `Translation review Review skipped: the LLM gave no usable answer, so the translation stays as it is. ${OFF_NOTE} Review again`,
  );
});

test("a review skipped because the LLM was unreachable or the window too small says which", () => {
  assert.match(
    render({ status: "skipped", reason: "unreachable" }).text,
    /Review skipped: the LLM could not be reached, so the translation stays as it is\./,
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
    /1 was corrected\. Lines not reviewed: 40 of 300\. The LLM gave no usable answer for that part of the file, so those lines stay as translated\. .* Review again$/,
  );
  assert.deepEqual(page.buttons, ["Review again"]);
});

test("a complete review offers no second review", () => {
  const page = render(flagged, seeded({ outcome: flagged, flags: [flag(1, "meaning")] }));
  assert.deepEqual(page.buttons, []);
});

test("a review that ran out of time says how many lines it did not reach", () => {
  const partial = { ...fixed, gap: { lines: 260, of: 300, reason: "out_of_time" } } as const satisfies ReviewOutcome;
  const page = render(partial, seeded({ outcome: partial, flags: [flag(1, "omission", true)] }));
  assert.match(
    page.text,
    /Lines not reviewed: 260 of 300\. The review ran out of time before it reached them, so those lines stay as translated\./,
  );
  assert.match(
    render({ status: "skipped", reason: "out_of_time" }).text,
    /Review skipped: it ran out of time before it checked a line, so the translation stays as it is\./,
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

test("a dismissed flag leaves the counts, and a review whose flags were all dismissed says so", () => {
  const flags = [flag(2, "meaning"), flag(4, "meaning", false, true), flag(9, "untranslated", false, true)];
  const page = render(flagged, seeded({ outcome: flagged, flags }));
  const chips = Array.from(page.html.matchAll(/<li[^>]*>([^<]+)<\/li>/g), (match) => match[1]);
  assert.deepEqual(chips, ["1 meaning error"]);
  assert.match(page.text, /Review flagged 1 line\./);
  const dismissed = flags.map((each) => ({ ...each, dismissed: true }));
  assert.equal(
    render(flagged, seeded({ outcome: flagged, flags: dismissed })).text,
    "Translation review Every flag this review raised was dismissed.",
  );
});

test("a preview that holds no review, as after a rerun began, hides the section", () => {
  assert.equal(render(flagged, seeded()).text, "");
});
