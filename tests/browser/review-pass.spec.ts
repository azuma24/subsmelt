import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import Database from "better-sqlite3";
import type { ReviewFlag, ReviewOutcome } from "../../src/shared/review";
import { test, expect, type AppFixture } from "./fixtures";

const SOURCE_TEXT = [
  ["Set course for Anchor."],
  ["We land at dawn."],
  ["Keep the engines warm,", "we may need to leave fast."],
  ["Thank you."],
];
const OUTPUT_TEXT = [
  ["Cap sur Serenity."],
  ["Nous atterrissons au crépuscule."],
  ["Gardez les moteurs chauds,", "nous devrons peut-être partir vite."],
  ["Thank you."],
];

const srt = (texts: string[][]) =>
  texts.map((text, i) => `${i + 1}\n00:00:0${2 * i},000 --> 00:00:0${2 * i + 1},500\n${text.join("\n")}\n`).join("\n");

const cueTexts = (file: string) =>
  fs
    .readFileSync(file, "utf8")
    .replace(/^﻿/, "")
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n{2,}/)
    .map((block) => block.split("\n").slice(2));

const FLAGS: ReviewFlag[] = [
  {
    index: 1,
    issue: "name_or_number",
    note: "The source names Anchor, not Serenity.",
    suggestion: "Cap sur Anchor.",
    translation: "Cap sur Serenity.",
    applied: false,
  },
  {
    index: 2,
    issue: "meaning",
    note: "Dawn is morning, not dusk.",
    suggestion: "Nous atterrissons à l'aube.",
    translation: "Nous atterrissons au crépuscule.",
    applied: false,
  },
  {
    index: 4,
    issue: "untranslated",
    note: "Left in English.",
    suggestion: "Merci.",
    translation: "Thank you.",
    applied: false,
  },
];

async function reviewedJob(
  app: AppFixture,
  name: string,
  review: { outcome: ReviewOutcome | null; flags: ReviewFlag[]; output?: string[][] },
  whileStopped?: (output: string) => void,
) {
  const id = await app.enqueue(name);
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  const source = path.join(app.directories.media, name);
  const output = (await app.jobs()).find((job) => job.id === id)?.output_path as string;
  fs.writeFileSync(source, srt(SOURCE_TEXT));
  fs.writeFileSync(output, srt(review.output ?? OUTPUT_TEXT));
  await app.stop();
  app.completeWhileStopped(id);
  if (review.outcome) app.reviewWhileStopped(id, { outcome: review.outcome, flags: review.flags });
  whileStopped?.(output);
  await app.start();
  return { source, output };
}

async function openFile(page: Page, app: AppFixture, name: RegExp) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page.getByRole("button", { name }).first().click();
}

async function openDetails(page: Page) {
  await page.getByRole("button", { name: "Show job details" }).click();
  const details = page.getByRole("dialog", { name: "Job Details" });
  await expect(details).toBeVisible();
  return details;
}

const line = (page: Page, index: number) => page.locator(`#preview-line-${index}`);

test("a flagging review counts its flags in the details, and Apply in the preview writes the suggestion to the file", async ({
  page,
  app,
}) => {
  const { source, output } = await reviewedJob(app, "Serenity log.srt", {
    outcome: { status: "reviewed", mode: "flag" },
    flags: FLAGS,
  });
  await openFile(page, app, /Serenity log\.srt/);
  let details = await openDetails(page);
  for (const chip of ["1 meaning error", "1 wrong name or number", "1 in the wrong language"]) {
    await expect(details.getByText(chip, { exact: true })).toBeVisible();
  }
  const summary =
    "Review flagged 3 lines. The preview shows why each was flagged and offers any suggestion with Apply.";
  await expect(details.getByText(summary)).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  await expect(line(page, 1)).toContainText("Wrong name or number");
  await expect(line(page, 1)).toContainText("The source names Anchor, not Serenity.");
  await expect(line(page, 1)).toContainText("Suggestion: Cap sur Anchor.");
  await expect(line(page, 3).getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  await expect(line(page, 3)).not.toContainText("Suggestion:");

  const onlyFlagged = page.getByRole("button", { name: /^Show only \d+ flagged lines?$/ });
  await onlyFlagged.click();
  await expect(onlyFlagged).toHaveAttribute("aria-pressed", "true");
  await expect(line(page, 3)).toHaveCount(0);
  await expect(line(page, 4)).toBeVisible();
  await onlyFlagged.click();
  await expect(line(page, 3)).toBeVisible();

  const editor = line(page, 1).getByRole("textbox");
  await editor.fill("Cap sur Anchor, vite.");
  await expect(page.getByRole("button", { name: "Save changes (1)" })).toBeVisible();
  await line(page, 1).getByRole("button", { name: "Apply to line 1" }).focus();
  await page.keyboard.press("Enter");
  await expect(line(page, 1)).toContainText("Corrected Before: Cap sur Serenity.");
  await expect(line(page, 1).getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  await expect(line(page, 1).locator('[tabindex="-1"]'), "focus stays on the line Apply corrected").toBeFocused();
  await expect(editor).toHaveValue("Cap sur Anchor.");
  await expect(page.getByRole("button", { name: "Save changes", exact: true })).toBeDisabled();

  const cues = cueTexts(output);
  expect(cues[0]).toEqual(["Cap sur Anchor."]);
  expect(cues.slice(1)).toEqual(OUTPUT_TEXT.slice(1));
  expect(fs.readFileSync(source, "utf8")).toBe(srt(SOURCE_TEXT));

  await page.keyboard.press("Escape");
  details = await openDetails(page);
  await expect(
    details.getByText("Review flagged 3 lines. 1 now holds its suggestion.", { exact: false }),
  ).toBeVisible();
});

test("a fixing review says what it corrected, and Apply on a file another job owns says so and writes nothing", async ({
  page,
  app,
}) => {
  const otherJob = await app.enqueue("Anchor log.srt");
  const fixed = [{ ...FLAGS[0], applied: true }, FLAGS[1]];
  const corrected = [["Cap sur Anchor."], ...OUTPUT_TEXT.slice(1)];
  const { output } = await reviewedJob(
    app,
    "Serenity fixed.srt",
    { outcome: { status: "reviewed", mode: "fix" }, flags: fixed, output: corrected },
    (owned) => {
      app.completeWhileStopped(otherJob);
      app.claimOutputWhileStopped(otherJob, owned);
    },
  );
  const before = fs.readFileSync(output, "utf8");

  await openFile(page, app, /Serenity fixed\.srt/);
  const details = await openDetails(page);
  await expect(details.getByText("1 meaning error", { exact: true })).toBeVisible();
  await expect(details.getByText("1 wrong name or number", { exact: true })).toBeVisible();
  await expect(
    details.getByText("Review flagged 2 lines. 1 was corrected. 1 still needs a look in the preview."),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  await expect(line(page, 1)).toContainText("Corrected Before: Cap sur Serenity.");
  await expect(line(page, 1).getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  await line(page, 2).getByRole("button", { name: "Apply to line 2" }).click();
  await expect(line(page, 2).getByRole("alert")).toHaveText(
    "Another job writes this file, or it is being translated. Edit this line from that job once it finishes.",
  );
  await expect(line(page, 2).getByRole("button", { name: "Apply to line 2" })).toBeVisible();
  expect(fs.readFileSync(output, "utf8")).toBe(before);
});

test("a line changed since the review keeps its suggestion without Apply and says so once, and an edit holding a timing line or a blank line is refused with its reason", async ({
  page,
  app,
}) => {
  const changed = [OUTPUT_TEXT[0], ["Nous atterrissons au lever du jour."], ...OUTPUT_TEXT.slice(2)];
  const { output } = await reviewedJob(app, "Serenity changed.srt", {
    outcome: { status: "reviewed", mode: "flag", gap: { lines: 1, of: 4, reason: "no_answer" } },
    flags: FLAGS,
    output: changed,
  });

  await openFile(page, app, /Serenity changed\.srt/);
  const details = await openDetails(page);
  await expect(
    details.getByText(
      "Lines not reviewed: 1 of 4. The LLM gave no usable answer for that part of the file, so those lines stay as translated.",
    ),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  await expect(line(page, 2)).toContainText("Suggestion: Nous atterrissons à l'aube.");
  await expect(line(page, 2)).toContainText("This line changed since the review.");
  await expect(line(page, 2).getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  await expect(line(page, 1).getByRole("button", { name: "Apply to line 1" })).toBeVisible();

  // The open preview reads the file again every few seconds; one landing between this edit and the
  // click would rightly hide Apply. Its readings wait until the click, so the server is what refuses.
  let clicked!: () => void;
  const afterClick = new Promise<void>((resolve) => {
    clicked = resolve;
  });
  await page.route(/\/api\/jobs\/\d+\/preview$/, async (route) => {
    await afterClick;
    await route.continue();
  });
  const editedElsewhere = srt([["Cap sur Serenity, vite."], ...changed.slice(1)]);
  fs.writeFileSync(output, editedElsewhere);
  await line(page, 1).getByRole("button", { name: "Apply to line 1" }).click();
  clicked();
  await page.unroute(/\/api\/jobs\/\d+\/preview$/);
  await expect(line(page, 1).getByRole("alert")).toHaveText("This line changed since the review.");
  await expect(line(page, 1).getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  await expect(line(page, 1).getByText("This line changed since the review.")).toHaveCount(1);
  expect(fs.readFileSync(output, "utf8")).toBe(editedElsewhere);

  await line(page, 3).getByRole("textbox").fill("Gardez les moteurs chauds,\n00:00:09,000 --> 00:00:10,000");
  await page.getByRole("button", { name: "Save changes (1)" }).click();
  await expect(
    page.getByText(
      "Line 3 has a line that players read as a timing line, which would start a new cue. Change it and save again.",
    ),
  ).toBeVisible();
  expect(fs.readFileSync(output, "utf8")).toBe(editedElsewhere);

  await line(page, 3).getByRole("textbox").fill("Gardez les moteurs chauds,\n\nnous partons.");
  await page.getByRole("button", { name: "Save changes (1)" }).click();
  await expect(
    page.getByText(
      "Line 3 has a blank line inside it, and most players end the cue there. Remove the blank line and save again.",
    ),
  ).toBeVisible();
  expect(fs.readFileSync(output, "utf8")).toBe(editedElsewhere);

  await line(page, 3).getByRole("textbox").fill("Gardez les moteurs chauds,\nnous --> partir.");
  await page.getByRole("button", { name: "Save changes (1)" }).click();
  await expect(page.getByText("Saved 1 line(s)")).toBeVisible();
  expect(fs.readFileSync(output, "utf8")).toContain(
    "00:00:04,000 --> 00:00:05,500\nGardez les moteurs chauds,\nnous --> partir.\n\n4\n",
  );
});

test("Translation review starts off, and choosing Flag saves at once and stays chosen after a reload", async ({
  page,
  app,
}) => {
  expect((await app.settings()).review_pass).toBe("off");
  await page.goto(`${app.url}/settings?section=engine`);
  await page.getByRole("button", { name: "Advanced" }).click();
  const review = page.getByRole("radiogroup", { name: "Translation review" });
  await expect(review.getByRole("radio", { name: "Off" })).toBeChecked();
  await review.getByRole("radio", { name: "Flag", exact: true }).check();
  await expect.poll(async () => (await app.settings()).review_pass).toBe("flag");
  await page.reload();
  await page.getByRole("button", { name: "Advanced" }).click();
  await expect(
    page.getByRole("radiogroup", { name: "Translation review" }).getByRole("radio", { name: "Flag", exact: true }),
  ).toBeChecked();
});

test("Dismiss takes a flag out of the counts and its line's mark, with Undo in its place, and leaves the file alone", async ({
  page,
  app,
}) => {
  const { output } = await reviewedJob(app, "Serenity dismiss.srt", {
    outcome: { status: "reviewed", mode: "flag" },
    flags: FLAGS,
  });
  const before = fs.readFileSync(output, "utf8");
  await openFile(page, app, /Serenity dismiss\.srt/);
  await page.getByRole("button", { name: "Preview", exact: true }).first().click();

  await line(page, 1).getByRole("button", { name: "Dismiss the flag on line 1" }).focus();
  await page.keyboard.press("Enter");
  const undo = line(page, 1).getByRole("button", { name: "Undo the dismissal on line 1" });
  await expect(undo, "focus moves to Undo in place of the note").toBeFocused();
  await expect(line(page, 1)).toContainText("Flag dismissed");
  await expect(line(page, 1)).not.toContainText("The source names Anchor");

  await page.keyboard.press("Enter");
  const dismiss = line(page, 1).getByRole("button", { name: "Dismiss the flag on line 1" });
  await expect(dismiss, "Undo brings the note back with focus on its Dismiss").toBeFocused();
  await expect(line(page, 1)).toContainText("The source names Anchor");

  await page.keyboard.press("Enter");
  await expect(undo).toBeFocused();
  const onlyFlagged = page.getByRole("button", { name: /^Show only \d+ flagged lines?$/ });
  await onlyFlagged.click();
  await expect(line(page, 1), "a line dismissed here stays listed with its Undo").toBeVisible();
  await onlyFlagged.click();
  await page.keyboard.press("Escape");

  const details = await openDetails(page);
  await expect(details.getByText("1 meaning error", { exact: true })).toBeVisible();
  await expect(details.getByText("1 wrong name or number", { exact: true })).toHaveCount(0);
  await expect(details.getByText("Review flagged 2 lines.", { exact: false })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  await expect(line(page, 2)).toContainText("Dawn is morning, not dusk.");
  await expect(line(page, 1), "reopened, the dismissed flag is a muted note").toContainText("Flag dismissed");
  await expect(line(page, 1)).not.toContainText("The source names Anchor");
  await expect(page.getByRole("button", { name: "Apply all (2)" }), "it stays out of the counts").toBeVisible();
  await line(page, 1).getByRole("button", { name: "Undo the dismissal on line 1" }).click();
  await expect(line(page, 1)).toContainText("The source names Anchor");
  await expect(page.getByRole("button", { name: "Apply all (3)" })).toBeVisible();
  expect(fs.readFileSync(output, "utf8")).toBe(before);
});

test("a file whose review waits or runs stays a finished translation, says so, and Cancel leaves it as it was", async ({
  page,
  app,
}) => {
  const { output } = await reviewedJob(app, "Serenity waits.srt", { outcome: null, flags: [] });
  const before = fs.readFileSync(output, "utf8");
  // The one connection is held by a translation the fake model never answers, so the review waits behind it.
  const busy = await app.enqueue("Anchor busy.srt");
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === busy)?.status).toBe("translating");

  const queueReview = async () => {
    const details = await openDetails(page);
    await details.getByRole("button", { name: "Review now" }).click();
    await page
      .getByRole("dialog", { name: "Review this translation?" })
      .getByRole("button", { name: "Review now" })
      .click();
    return details;
  };
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=done`);
  const row = page.getByRole("button", { name: /Serenity waits\.srt/ }).first();
  await row.click();
  let details = await queueReview();
  await expect(details.getByText("Waiting in the queue to review this translation.")).toBeVisible();
  await expect(details.getByText("Done", { exact: true }), "the job is still done").toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await expect(row, "the file stays under Done, with its review named on the row").toContainText("Review queued");
  await expect(page.getByText("1 waiting for review")).toBeVisible();
  await expect(page.getByRole("button", { name: "Preview", exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Place \d+ in the queue/)).toHaveCount(0);

  details = await openDetails(page);
  await details.getByRole("button", { name: "Cancel review" }).click();
  await expect(details.getByText("This translation has not been reviewed.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details, "Cancel review keeps focus in the details, so Escape still closes them").toBeHidden();
  await expect(row).not.toContainText("Review queued");

  expect((await fetch(`${app.url}/api/jobs/${busy}/cancel`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === busy)?.status).toBe("error");
  details = await queueReview();
  await expect(
    details.getByText("Reviewing this translation now. The earlier findings stay until it finishes."),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(row).toContainText("Reviewing translation…");
  await expect(page.getByRole("list", { name: "Currently translating" })).toContainText("Serenity waits.fra.srt");
  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  await expect(line(page, 1), "the preview opens on the finished file").toContainText("Cap sur Serenity.");
  await page.keyboard.press("Escape");

  details = await openDetails(page);
  await details.getByRole("button", { name: "Cancel review" }).click();
  await expect(details.getByText("This translation has not been reviewed.")).toBeVisible();
  expect(fs.readFileSync(output, "utf8")).toBe(before);
  expect(fs.existsSync(`${output}.part.json`), "a cancelled review leaves no progress file").toBe(false);
});

test("Apply all writes every suggestion on offer after a confirm, and says what it skipped and why", async ({
  page,
  app,
}) => {
  const { output } = await reviewedJob(app, "Serenity apply all.srt", {
    outcome: { status: "reviewed", mode: "flag" },
    flags: FLAGS,
  });
  await openFile(page, app, /Serenity apply all\.srt/);
  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  const applyAll = page.getByRole("button", { name: "Apply all (3)" });
  await expect(applyAll).toBeVisible();

  const editedElsewhere = srt([["Cap sur Serenity, vite."], ...OUTPUT_TEXT.slice(1)]);
  fs.writeFileSync(output, editedElsewhere);
  await applyAll.click();
  const confirm = page.getByRole("dialog", { name: "Apply 3 suggestions?" });
  await expect(confirm).toContainText("A line changed since the review");
  await confirm.getByRole("button", { name: "Apply all" }).click();

  await expect(page.getByText("Applied 2 suggestions. Skipped 1 line that changed since the review.")).toBeVisible();
  expect(cueTexts(output)).toEqual([
    ["Cap sur Serenity, vite."],
    ["Nous atterrissons à l'aube."],
    OUTPUT_TEXT[2],
    ["Merci."],
  ]);
  await expect(page.getByRole("button", { name: /^Apply all/ })).toHaveCount(0);
  await expect(line(page, 2)).toContainText("Corrected Before: Nous atterrissons au crépuscule.");
});

test("Review now runs the review alone on a translation made with the review off, and its flags show in the details", async ({
  page,
  app,
}) => {
  app.answerReviews([
    {
      index: 1,
      issue: "name_or_number",
      note: "The source names Anchor, not Serenity.",
      suggestion: "Cap sur Anchor.",
    },
  ]);
  const { output } = await reviewedJob(app, "Serenity unreviewed.srt", { outcome: null, flags: [] });
  const before = fs.readFileSync(output, "utf8");
  await openFile(page, app, /Serenity unreviewed\.srt/);
  const details = await openDetails(page);
  await expect(details.getByText("This translation has not been reviewed.")).toBeVisible();
  await expect(details.getByText(/Translation review is off for this folder, so this runs in Flag mode/)).toBeVisible();

  await details.getByRole("button", { name: "Review now" }).click();
  const confirm = page.getByRole("dialog", { name: "Review this translation?" });
  await expect(confirm).toContainText("It costs about one more pass of the file's input tokens");
  await confirm.getByRole("button", { name: "Review now" }).click();

  await expect(details.getByText("Review flagged 1 line.", { exact: false })).toBeVisible();
  await expect(details.getByText("1 wrong name or number", { exact: true })).toBeVisible();
  expect(fs.readFileSync(output, "utf8")).toBe(before);
  await expect(details.getByRole("button", { name: /^Review/ }), "a complete review offers no second one").toHaveCount(
    0,
  );
});

test("a setting changed to Flag and fix while the confirm is open still runs the Flag review the confirm named", async ({
  page,
  app,
}) => {
  app.answerReviews([
    {
      index: 1,
      issue: "name_or_number",
      note: "The source names Anchor, not Serenity.",
      suggestion: "Cap sur Anchor.",
    },
  ]);
  const { output } = await reviewedJob(app, "Serenity confirmed.srt", { outcome: null, flags: [] });
  const before = fs.readFileSync(output, "utf8");
  await openFile(page, app, /Serenity confirmed\.srt/);
  const details = await openDetails(page);
  await details.getByRole("button", { name: "Review now" }).click();
  const confirm = page.getByRole("dialog", { name: "Review this translation?" });
  await expect(confirm).toContainText("Nothing in the file changes.");

  const saved = await fetch(`${app.url}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ review_pass: "fix" }),
  });
  expect(saved.ok).toBe(true);
  expect((await app.settings()).review_pass).toBe("fix");
  await confirm.getByRole("button", { name: "Review now" }).click();

  await expect(details.getByText("Review flagged 1 line.", { exact: false })).toBeVisible();
  expect(fs.readFileSync(output, "utf8"), "the review the confirm called Flag wrote nothing").toBe(before);
});

test("Review now in a folder that reviews in Flag and fix names that mode and asks for it, the global review off", async ({
  page,
  app,
}) => {
  app.answerReviews([
    {
      index: 1,
      issue: "name_or_number",
      note: "The source names Anchor, not Serenity.",
      suggestion: "Cap sur Anchor.",
    },
  ]);
  fs.mkdirSync(path.join(app.directories.media, "Movies"), { recursive: true });
  const { output } = await reviewedJob(app, "Movies/Serenity folder.srt", { outcome: null, flags: [] }, () => {
    const database = new Database(path.join(app.directories.data, "subsmelt.db"));
    database
      .prepare(
        "INSERT INTO folder_settings (path, automation, source_kind, no_subtitle, without_video, review_pass) VALUES ('Movies', 'inherit', 'inherit', 'inherit', 'inherit', 'fix')",
      )
      .run();
    database.close();
  });
  expect((await app.settings()).review_pass).toBe("off");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all&folder=Movies`);
  await page
    .getByRole("button", { name: /Serenity folder\.srt/ })
    .first()
    .click();
  const details = await openDetails(page);
  await expect(
    details.getByText("Flag and fix mode: it also writes each correction it can make into the file."),
  ).toBeVisible();

  const asked = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/review"));
  await details.getByRole("button", { name: "Review now" }).click();
  const confirm = page.getByRole("dialog", { name: "Review this translation?" });
  await expect(confirm).toContainText("writes the corrections it can make into the file");
  await confirm.getByRole("button", { name: "Review now" }).click();

  expect((await asked).postDataJSON()).toEqual({ mode: "fix" });
  await expect.poll(() => cueTexts(output)[0]).toEqual(["Cap sur Anchor."]);
});
