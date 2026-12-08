import test from "node:test";
import assert from "node:assert/strict";
import type { ReviewFlag } from "../../../shared/review";
import { ApiError } from "../../api";
import { type Bundle, createI18n } from "../../i18n";
import en from "../../locales/en/translation.json";
import { renderPage } from "../../test-render";
import { type ApplyState, ReviewFlagNote } from "./ReviewFlagNote";
import { applyErrorMessage } from "./useReviewApply";

const t = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } }).t;

const flag: ReviewFlag = {
  index: 4,
  issue: "name_or_number",
  note: "The source names Anchor, not Serenity.",
  suggestion: "Cap sur Anchor.",
  translation: "Cap sur Serenity.",
  applied: false,
};

const render = (shown: ReviewFlag, state?: ApplyState, current = shown.translation) =>
  renderPage(<ReviewFlagNote descriptionId="note-4" flag={shown} current={current} state={state} onApply={() => {}} />);

test("a flagged line names its issue and the review's note, and offers the suggestion with Apply", () => {
  const page = render(flag);
  assert.equal(
    page.text,
    "Wrong name or number The source names Anchor, not Serenity. Suggestion: Cap sur Anchor. Apply to line 4",
  );
  assert.deepEqual(page.buttons, ["Apply to line 4"]);
  assert.doesNotMatch(page.html, /aria-disabled="/);
  const described = /<div id="note-4"[^>]*>([\s\S]*?)<\/div><button/.exec(page.html);
  assert.ok(described, "the note's id holds the issue, note and suggestion, not the button");
});

test("while Apply runs, its button says so and is busy", () => {
  const page = render(flag, { status: "applying" });
  assert.deepEqual(page.buttons, ["Applying… to line 4"]);
  assert.match(page.html, /aria-disabled="true"/);
});

test("a failed Apply keeps the button and shows why under the line", () => {
  const page = render(flag, { status: "failed", message: "Output file not found" });
  assert.match(page.html, /role="alert"/);
  assert.match(page.text, /Apply to line 4 Output file not found$/);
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
    "Wrong name or number The source names Anchor, not Serenity. Suggestion: Cap sur Anchor. This line changed since the review.",
  );
  assert.deepEqual(page.buttons, []);
});

test("Apply refused because the line changed since the review says so once, in place of Apply", () => {
  const page = render(
    flag,
    { status: "failed", message: "This line changed since the review." },
    "Cap sur Anchor, vite.",
  );
  assert.equal(page.text.split("This line changed since the review.").length, 2, page.text);
  assert.match(page.html, /role="alert"/);
  assert.deepEqual(page.buttons, []);
});

test("a flag without a suggestion shows the note alone", () => {
  const { suggestion: _, ...bare } = flag;
  const page = render(bare);
  assert.equal(page.text, "Wrong name or number The source names Anchor, not Serenity.");
  assert.deepEqual(page.buttons, []);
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
