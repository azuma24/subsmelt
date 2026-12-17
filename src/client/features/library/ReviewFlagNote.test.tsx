import test from "node:test";
import assert from "node:assert/strict";
import type { JobReviewFlag } from "../../../shared/review";
import { ApiError } from "../../api";
import { type Bundle, createI18n } from "../../i18n";
import en from "../../locales/en/translation.json";
import { renderPage } from "../../test-render";
import { appliedMessage } from "./ApplyAllSuggestions";
import { type FlagActionState, ReviewFlagNote } from "./ReviewFlagNote";
import { applyErrorMessage } from "./useReviewActions";

const t = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } }).t;

const flag: JobReviewFlag = {
  index: 4,
  issue: "name_or_number",
  note: "The source names Anchor, not Serenity.",
  suggestion: "Cap sur Anchor.",
  translation: "Cap sur Serenity.",
  applied: false,
  dismissed: false,
};
const DISMISS = "Dismiss the flag on line 4";

const render = (shown: JobReviewFlag, state?: FlagActionState, current = shown.translation) =>
  renderPage(
    <ReviewFlagNote
      descriptionId="note-4"
      flag={shown}
      current={current}
      state={state}
      onApply={() => {}}
      onDismiss={() => {}}
    />,
  );

test("a flagged line names its issue and the review's note, and offers the suggestion with Apply and the flag's Dismiss", () => {
  const page = render(flag);
  assert.equal(
    page.text,
    `Wrong name or number The source names Anchor, not Serenity. Suggestion: Cap sur Anchor. Apply to line 4 ${DISMISS}`,
  );
  assert.deepEqual(page.buttons, ["Apply to line 4", DISMISS]);
  assert.doesNotMatch(page.html, /aria-disabled="/);
  const described = /<div id="note-4"[^>]*>([\s\S]*?)<\/div><span[^>]*><button/.exec(page.html);
  assert.ok(described, "the note's id holds the issue, note and suggestion, not the button");
});

test("while Apply runs, its button says so and is busy", () => {
  const page = render(flag, { status: "applying" });
  assert.deepEqual(page.buttons, ["Applying… to line 4", DISMISS]);
  assert.match(page.html, /aria-disabled="true"/);
});

test("a failed Apply keeps the button and shows why under the line", () => {
  const page = render(flag, { status: "failed", message: "Output file not found" });
  assert.match(page.html, /role="alert"/);
  assert.match(page.text, /Apply to line 4 Dismiss the flag on line 4 Output file not found$/);
});

test("a line that holds its suggestion shows it was corrected and the text it replaced, without Apply", () => {
  const page = render({ ...flag, applied: true });
  assert.match(page.text, /Corrected Before: Cap sur Serenity\.$/);
  assert.match(page.html, /<del[^>]*>Cap sur Serenity\.<\/del>/);
  assert.deepEqual(page.buttons, []);
  assert.doesNotMatch(page.text, /Suggestion:/);
});

test("a line changed since the review keeps the suggestion to read and says so in place of Apply", () => {
  const page = render(flag, undefined, "Cap sur Anchor, vite.");
  assert.equal(
    page.text,
    `Wrong name or number The source names Anchor, not Serenity. Suggestion: Cap sur Anchor. This line changed since the review. ${DISMISS}`,
  );
  assert.deepEqual(page.buttons, [DISMISS]);
});

test("Apply refused because the line changed since the review says so once, in place of Apply", () => {
  const page = render(
    flag,
    { status: "failed", message: "This line changed since the review." },
    "Cap sur Anchor, vite.",
  );
  assert.equal(page.text.split("This line changed since the review.").length, 2, page.text);
  assert.match(page.html, /role="alert"/);
  assert.deepEqual(page.buttons, [DISMISS]);
});

test("a flag without a suggestion shows the note alone", () => {
  const { suggestion: _, ...bare } = flag;
  const page = render(bare);
  assert.equal(page.text, `Wrong name or number The source names Anchor, not Serenity. ${DISMISS}`);
  assert.deepEqual(page.buttons, [DISMISS]);
});

test("Apply refused because another job owns the output says so in its own words", () => {
  const conflict = new ApiError("This output belongs to another job", 409, "/api/jobs/7/cues", "output_in_use");
  assert.equal(
    applyErrorMessage(t, conflict),
    "Another job writes this file, or it is being translated. Edit this line from that job once it finishes.",
  );
  const stale = new ApiError(
    "The line changed since the review",
    409,
    "/api/jobs/7/review-flags/4/apply",
    "review_line_changed",
  );
  assert.equal(applyErrorMessage(t, stale), "This line changed since the review.");
  const missing = new ApiError("Output file not found", 404, "/api/jobs/7/cues");
  assert.equal(applyErrorMessage(t, missing), "Output file not found");
  assert.equal(
    applyErrorMessage(t, new TypeError("Failed to fetch")),
    "Could not apply the suggestion. Check the connection to SubSmelt and try again.",
  );
});

test("a dismissed flag stays as a muted note that names its issue, without its note, and offers Undo", () => {
  const page = render({ ...flag, dismissed: true });
  assert.equal(
    page.text,
    `${t(`review.issue.${flag.issue}`)} Flag dismissed: it no longer counts, and the line is no longer marked. Undo the dismissal on line 4`,
  );
  assert.deepEqual(page.buttons, ["Undo the dismissal on line 4"]);
});

test("while Dismiss runs, its button is busy and Apply stays", () => {
  const page = render(flag, { status: "dismissing" });
  assert.deepEqual(page.buttons, ["Apply to line 4", DISMISS]);
  assert.match(page.html, /aria-disabled="true"[^>]*>Dismiss/);
});

test("Apply all says what it applied, and how many it skipped for each reason", () => {
  assert.equal(appliedMessage(t, { applied: [1, 2, 5], skipped: [] }), "Applied 3 suggestions.");
  assert.equal(
    appliedMessage(t, {
      applied: [2],
      skipped: [
        { index: 1, reason: "changed" },
        { index: 3, reason: "unsafe" },
        { index: 4, reason: "unsafe" },
      ],
    }),
    "Applied 1 suggestion. Skipped 1 line that changed since the review. Skipped 2 suggestions that would change their line's breaks, tags or cues.",
  );
  assert.equal(
    appliedMessage(t, { applied: [], skipped: [{ index: 1, reason: "changed" }] }),
    "No suggestion was applied. Skipped 1 line that changed since the review.",
  );
});
