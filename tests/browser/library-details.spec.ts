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

async function finishedJob(app: AppFixture, name: string): Promise<number> {
  const id = await app.enqueue(name);
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  const output = (await app.jobs()).find((job) => job.id === id)?.output_path as string;
  fs.writeFileSync(output, "1\n00:00:00,000 --> 00:00:02,000\nUne salutation fictive.\n");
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

test("a subtitle without a video in a folder that skips such subtitles says so, and opens the folder's settings", async ({
  page,
  app,
}) => {
  app.addSubtitle("Serenity/Lone talk.en.srt");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all&folder=Serenity`);
  await page.getByRole("button", { name: /Lone talk\.en\.srt/ }).click();
  await expect(page.getByText("Subtitles without a video are skipped in this folder.")).toBeVisible();
  await expect(page.getByText("Add one under Settings > Languages")).toHaveCount(0);
  await page.getByRole("button", { name: "Open folder settings" }).click();
  await expect(page.getByRole("dialog", { name: "Serenity" })).toBeVisible();
});

test("on a phone the language filter loads scrolled to its start", async ({ page, app }) => {
  await post(app, "/api/settings", { translate_without_video: "on" });
  // A long language name widens the filter until the first status chip no longer fits beside it.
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
  const filter = strip.getByRole("combobox").first();
  await expect(filter).toBeVisible();
  await page.waitForTimeout(300);
  expect(await strip.evaluate((row) => row.scrollLeft)).toBe(0);
  const [rowBox, filterBox] = [await strip.boundingBox(), await filter.boundingBox()];
  expect(filterBox?.x ?? -1).toBeGreaterThanOrEqual(rowBox?.x ?? 0);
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
  await page.getByRole("button", { name: "Scan", exact: true }).click();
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
  await page.getByRole("button", { name: /Anchor talk\.mp4/ }).click();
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
  const jobs = await app.jobs();
  expect(jobs.find((job) => job.id === stale)).toBeUndefined();
  expect(jobs.map((job) => path.basename(job.output_path))).toEqual([path.basename(output)]);
});
