import fs from "node:fs";
import path from "node:path";
import { test, expect, type AppFixture } from "./fixtures";

async function post(app: AppFixture, route: string, body: object): Promise<void> {
  const response = await fetch(`${app.url}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.ok, `${route} answered ${response.status}`).toBe(true);
}

async function finishedJob(
  app: AppFixture,
  name: string,
  outputText = "1\n00:00:00,000 --> 00:00:02,000\nUne salutation fictive.\n",
): Promise<number> {
  const id = await app.enqueue(name);
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  const output = (await app.jobs()).find((job) => job.id === id)?.output_path as string;
  fs.writeFileSync(output, outputText);
  await app.stop();
  app.completeWhileStopped(id);
  await app.start();
  return id;
}

test("closing the preview with an unsaved edit asks first, and Cancel keeps the edit", async ({ page, app }) => {
  await finishedJob(app, "Preview example.srt");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page
    .getByRole("button", { name: /Preview example\.srt/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  const editor = page.getByRole("textbox", { name: "Edit translation…" }).first();
  await editor.fill("Une salutation corrigée.");

  for (const close of [
    () => page.keyboard.press("Escape"),
    () => page.getByRole("button", { name: "Close", exact: true }).click(),
  ]) {
    await close();
    const ask = page.getByRole("dialog", { name: "Discard your edits?" });
    await expect(ask).toBeVisible();
    await ask.getByRole("button", { name: "Keep editing" }).click();
    await expect(editor).toHaveValue("Une salutation corrigée.");
  }

  await page.keyboard.press("Escape");
  await page
    .getByRole("dialog", { name: "Discard your edits?" })
    .getByRole("button", { name: "Discard edits" })
    .click();
  await expect(editor).toBeHidden();
});

test("text typed in the preview while a save is under way stays, and the next save writes it", async ({
  page,
  app,
}) => {
  const cues = (texts: string[]) =>
    texts.map((text, i) => `${i + 1}\n00:00:0${i * 2},000 --> 00:00:0${i * 2 + 2},000\n${text}\n`).join("\n");
  const source = path.join(app.directories.media, "Typing example.srt");
  const id = await finishedJob(app, "Typing example.srt", cues(["Un.", "Deux.", "Trois."]));
  fs.writeFileSync(source, cues(["One.", "Two.", "Three."]));
  const output = (await app.jobs()).find((job) => job.id === id)?.output_path as string;
  const saved = () => fs.readFileSync(output, "utf8").match(/^\D+\.$/gm);

  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let writes = 0;
  await page.route(/\/api\/jobs\/\d+\/cues$/, async (route) => {
    const response = await route.fetch();
    writes += 1;
    if (writes === 1) await held;
    await route.fulfill({ response });
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page
    .getByRole("button", { name: /Typing example\.srt/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  const editor = (line: number) => page.locator(`#preview-line-${line}`).getByRole("textbox");
  const save = page.getByRole("dialog").getByRole("button", { name: /^Save/ });
  await editor(1).fill("Un, corrigé.");
  await editor(2).fill("Deux, corrigé.");
  await save.click();
  await expect.poll(saved).toEqual(["Un, corrigé.", "Deux, corrigé.", "Trois."]);
  await editor(1).fill("Un, encore corrigé.");
  await editor(3).fill("Trois, corrigé.");
  release();

  await expect(page.getByText(/^Saved/)).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(editor(1)).toHaveValue("Un, encore corrigé.");
  await expect(editor(2)).toHaveValue("Deux, corrigé.");
  await expect(editor(3)).toHaveValue("Trois, corrigé.");
  await save.click();
  await expect.poll(saved).toEqual(["Un, encore corrigé.", "Deux, corrigé.", "Trois, corrigé."]);
  await expect(save).toBeDisabled();
});

test("a subtitle without a video in a folder that skips such subtitles says so, and opens the folder's settings", async ({
  page,
  app,
}) => {
  app.addSubtitle("Serenity/Lone talk.en.srt");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all&folder=Serenity`);
  await page.getByRole("button", { name: /^Needs attention\s*1$/ }).click();
  await expect(page.getByText("Skipped by folder · No video")).toBeVisible();
  await page.getByRole("button", { name: /Lone talk\.en\.srt/ }).click();
  await expect(page.getByText("Subtitles without a video are skipped in this folder.")).toBeVisible();
  await expect(page.getByText("Add one under Settings > Languages")).toHaveCount(0);
  await page.getByRole("button", { name: "Open folder settings" }).click();
  await expect(page.getByRole("dialog", { name: "Serenity" })).toBeVisible();
});

test("both filter pickers fit on a phone even with a long language name", async ({ page, app }) => {
  await post(app, "/api/settings", { translate_without_video: "on" });
  await post(app, "/api/tasks", {
    source_lang: "Automatic",
    target_lang: "Traditional Chinese (Taiwan)",
    lang_code: "chi",
    output_pattern: "{{name}}.chi.srt",
  });
  for (let index = 1; index <= 3; index++) await app.enqueue(`Filter example ${index}.srt`);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.addInitScript(() => localStorage.setItem("subsmelt_setup_dismissed", "1"));
  await page.goto(`${app.url}/?status=all`);
  const strip = page.locator("[data-scroll-strip]").first();
  const filter = strip.getByRole("combobox", { name: "Language" });
  await expect(filter).toBeVisible();
  await expect(strip.getByRole("combobox", { name: "Filter by status" })).toBeVisible();
  expect(await strip.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
});

test("on a phone Needs attention can transcribe only the selected videos with missing subtitles", async ({
  page,
  app,
}) => {
  await post(app, "/api/settings", { transcription_enabled: "1", transcription_backend_url: app.url });
  const paths = ["Missing A.mkv", "Missing B.mkv", "Missing C.mkv"].map((name) =>
    path.join(app.directories.media, name),
  );
  for (const video of paths) fs.writeFileSync(video, "video");
  app.addSubtitle("Lone.srt");
  let submitted: unknown;
  await page.route("**/api/transcribe/work", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 202, json: { items: [] } });
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${app.url}/?status=all`);
  await expect(page.getByRole("button", { name: "Review scan" })).toBeVisible();
  const filter = page.getByRole("combobox", { name: "Filter by status" });
  await filter.selectOption("attention");
  await expect(page).toHaveURL(/status=attention/);
  for (const name of ["Missing A.mkv", "Missing B.mkv", "Lone.srt"]) {
    await page.getByRole("checkbox", { name: `Select ${name}` }).check();
  }
  const selection = page.getByRole("region", { name: "Selected files" });
  await selection.getByRole("button", { name: "Transcribe 2" }).click();
  await expect(selection).toBeHidden();
  expect(submitted).toEqual({
    inputs: paths.slice(0, 2).map((input) => ({ kind: "file", input, request: { postAction: "transcribe_only" } })),
  });
});

test("the pin button never covers a folder's count", async ({ page, app }) => {
  for (let index = 1; index <= 3; index++) app.addSubtitle(`Serenity/Pin example ${index}.srt`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  const folders = page.getByRole("navigation", { name: "Folders" });
  const row = folders.getByRole("listitem").filter({ hasText: "Serenity" }).first();
  await row.hover();
  const pin = row.getByRole("button", { name: /^Pin Serenity/ });
  await expect(pin).toBeVisible();
  const count = row.getByText("3", { exact: true });
  const [pinBox, countBox] = [await pin.boundingBox(), await count.boundingBox()];
  expect(pinBox && countBox).toBeTruthy();
  if (!pinBox || !countBox) return;
  expect(countBox.x + countBox.width).toBeLessThanOrEqual(pinBox.x);
});

test("the scan dialog counts same-named folders of different shows apart, and names the root", async ({
  page,
  app,
}) => {
  await post(app, "/api/settings", { translate_without_video: "on" });
  app.addSubtitle("Show A/Season 1/A one.srt");
  app.addSubtitle("Show A/Season 1/A two.srt");
  app.addSubtitle("Show B/Season 1/B one.srt");
  app.addSubtitle("Root talk.srt");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page.getByRole("button", { name: "Review scan", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Show A/Season 1 (2 subtitles)");
  await expect(dialog).toContainText("Show B/Season 1 (1 subtitle)");
  await expect(dialog).toContainText("Media folder (1 subtitle)");
});

test("a subtitle deleted from disk leaves the file panel after a scan, and its replacement is translated", async ({
  page,
  app,
}) => {
  const media = app.directories.media;
  fs.writeFileSync(path.join(media, "Anchor talk.mp4"), "");
  const stale = await finishedJob(app, "Anchor talk.ko.srt");
  const output = (await app.jobs()).find((job) => job.id === stale)?.output_path as string;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page.getByRole("button", { name: /^Anchor talk\.mp4/ }).click();
  const panel = page.locator('aside[aria-labelledby="library-panel-title"]');
  await expect(panel.getByText("Anchor talk.ko.srt", { exact: true })).toBeVisible();

  // A scan judges only a job that ended before the scan's own second; nobody deletes a file that fast.
  await page.waitForTimeout(1100);
  fs.rmSync(path.join(media, "Anchor talk.ko.srt"));
  fs.rmSync(output);
  app.addSubtitle("Anchor talk.ja.srt");
  await page.getByRole("button", { name: "Scan", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Proceed", exact: true }).click();

  await expect(panel.getByText("Anchor talk.ja.srt", { exact: true })).toBeVisible();
  await expect(panel.getByText("Anchor talk.ko.srt", { exact: true })).toHaveCount(0);
  // The panel follows the scan's preview; the jobs change when the scan itself has answered.
  await expect.poll(async () => (await app.jobs()).some((job) => job.id === stale)).toBe(false);
  expect((await app.jobs()).map((job) => path.basename(job.output_path))).toEqual([path.basename(output)]);
});

test("a finished file's row opens its preview in one click, without the file panel", async ({ page, app }) => {
  await finishedJob(app, "One click.srt");
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${app.url}/?status=all`);
    await page.getByRole("button", { name: "Preview: One click.srt" }).click();
    await expect(page.getByText("Une salutation fictive.").first()).toBeVisible();
    await expect(page.locator("#library-panel-title")).toHaveCount(0);
  }
});

test("a finished file's preview shows its title in the translation's language, translated once and kept", async ({
  page,
  app,
}) => {
  await finishedJob(app, "Anchor talk.srt");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page.getByRole("button", { name: "Preview: Anchor talk.srt" }).click();
  await expect(page.getByText("Une conférence fictive")).toBeVisible();
  const sidecar = path.join(app.directories.media, ".subsmelt_titles.json");
  expect(JSON.parse(fs.readFileSync(sidecar, "utf8")).titles["Anchor talk"]).toBeTruthy();
  await page.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/preview-title-1280.png` : undefined });
  await page.setViewportSize({ width: 375, height: 700 });
  await page.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/preview-title-375.png` : undefined });
});

test("a translation under way can be previewed from its row and from the file panel, to peek at its progress", async ({
  page,
  app,
}) => {
  const id = await app.enqueue("Peek.srt");
  // The fake model holds the translation's request open, so the job stays under way.
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("translating");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);

  await page.getByRole("button", { name: "Preview: Peek.srt" }).click();
  await expect(page.getByRole("cell", { name: "A fictional greeting." })).toBeVisible();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/peek-preview.png` });
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /^Peek\.srt/ }).click();
  const panel = page.locator('aside[aria-labelledby="library-panel-title"]');
  await panel.getByRole("button", { name: "Row actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Preview" })).toBeVisible();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/peek-row.png` });
});

test("an open preview follows the translation and unlocks editing and download only when finished", async ({
  page,
  app,
}) => {
  const srtPath = path.join(app.directories.media, "Live.srt");
  const cues = Array.from({ length: 21 }, (_, i) => `${i + 1}\n00:00:00,000 --> 00:00:02,000\nGreeting ${i + 1}.\n`);
  fs.writeFileSync(srtPath, cues.join("\n"));
  await post(app, "/api/jobs/translate-file", { srtPath, taskId: 1 });
  await expect.poll(app.heldCalls).toBe(1);
  await page.goto(`${app.url}/?status=all`);
  await page.getByRole("button", { name: "Preview: Live.srt" }).click();
  const dialog = page.getByRole("dialog");
  const editor = dialog.getByRole("textbox", { name: "Edit translation…" }).first();
  const download = dialog.getByRole("link", { name: "Download", exact: true });
  await expect(dialog).toContainText("Translating · 0 / 21 lines · 0%");
  await expect(dialog).toContainText("Une conférence fictive");
  const progress = dialog.getByRole("progressbar");
  await expect(progress).toHaveJSProperty("position", 0);
  const translatedOnly = dialog.getByRole("button", { name: "Translated only" });
  await translatedOnly.click();
  await expect(dialog).toContainText("Waiting for the first translation…");
  await expect(dialog).not.toContainText("Greeting 1.");
  await expect(editor).toHaveCount(0);
  await expect(download).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Save changes" })).toHaveCount(0);

  // Record the brief highlight without racing its fade-out on a slow runner.
  const highlighted = await dialog.evaluateHandle((panel) => {
    const rows: string[] = [];
    panel.addEventListener("animationstart", (event) => {
      if (
        event instanceof AnimationEvent &&
        event.animationName === "preview-cue-completed" &&
        event.target instanceof HTMLElement
      )
        rows.push(event.target.id);
    });
    return rows;
  });
  app.answerChunk(Array.from({ length: 20 }, (_, i) => `Bonjour ${i + 1}.`));
  await expect(dialog).toContainText("Translating · 20 / 21 lines · 95%");
  expect(await progress.evaluate((bar: HTMLProgressElement) => bar.position)).toBeCloseTo(20 / 21, 2);
  await expect(dialog).toContainText("Bonjour 1.");
  await expect(dialog).not.toContainText("Greeting 21.");
  await expect.poll(() => highlighted.jsonValue()).toContain("preview-line-1");
  await expect(dialog.locator(".preview-cue-completed")).toHaveCount(0);
  await translatedOnly.click();
  await expect(dialog.getByText("Greeting 21.", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("searchbox")).toBeVisible();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/live-desktop.png` });
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(dialog).toContainText("Translating · 20 / 21 lines · 95%");
  await expect(editor).toHaveCount(0);
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/live-mobile.png` });
  const search = dialog.getByRole("searchbox");
  const toggle = dialog.getByRole("button", { name: /^Search/ });
  await expect(search).toBeHidden();
  await toggle.click();
  await expect(search).toBeFocused();
  await search.fill("Bonjour 19.");
  await expect(dialog).toContainText("Bonjour 19.");
  await expect(dialog).not.toContainText("Bonjour 1.");
  await dialog.getByRole("button", { name: "Clear search" }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await search.fill("Bonjour 10.");
  await search.press("Escape");
  await expect(search).toBeHidden();
  await expect(toggle).toBeFocused();
  await expect(dialog).toContainText("Bonjour 1.");
  expect(await highlighted.jsonValue()).not.toContain("preview-line-21");
  await translatedOnly.click();
  await expect.poll(app.heldCalls).toBe(2);
  app.answerChunk(["Bonjour 21."]);
  await expect(editor).toHaveValue("Bonjour 1.");
  await expect.poll(() => highlighted.jsonValue()).toContain("preview-line-21");
  expect((await highlighted.jsonValue()).filter((id) => id === "preview-line-1")).toHaveLength(1);
  await highlighted.dispose();
  await expect(editor).toBeEditable();
  await expect(download).toBeVisible();
  await expect(dialog).not.toContainText("Translating ·");
  await expect(progress).toHaveCount(0);
  await expect(translatedOnly).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Show only changed" })).toHaveAttribute("aria-pressed", "false");

  const [job] = await app.jobs();
  await post(app, `/api/jobs/${job.id}/force`, {});
  await expect(dialog).toContainText("Translating · 0 / 21 lines · 0%");
  await expect(dialog).not.toContainText("Bonjour 1.");
  await expect(editor).toHaveCount(0);
  await expect(download).toHaveCount(0);

  await post(app, "/api/queue/stop", {});
  await expect(dialog).toContainText("Pending");
  await expect(dialog).not.toContainText("Bonjour 1.");
  await expect(editor).toHaveCount(0);
  await expect(download).toHaveCount(0);
});

test("Preview distinguishes reviewing all translated lines from a finished job", async ({ page, app }) => {
  await post(app, "/api/settings", { review_pass: "flag" });
  await app.enqueue("Reviewing.srt");
  await expect.poll(app.heldCalls).toBe(1);
  await page.goto(`${app.url}/?status=all`);
  await page.getByRole("button", { name: "Preview: Reviewing.srt" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Translating · 0 / 1 line · 0%");
  app.answerChunk(["Une salutation fictive."]);
  // The fake holds the automatic review open after every subtitle line has arrived.
  await expect.poll(app.heldCalls).toBe(2);
  await expect(dialog).toContainText("Reviewing · 1 / 1 line · 100%");
  await expect(dialog).toContainText("Une salutation fictive.");
  await expect(dialog.getByRole("link", { name: "Download" })).toHaveCount(0);
  await expect(dialog.getByRole("textbox", { name: "Edit translation…" })).toHaveCount(0);
});
