import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { test, expect, type AppFixture } from "./fixtures";

const SOURCE = "宁静's 工程.srt";

async function finishedTranslation(app: AppFixture): Promise<string> {
  const id = await app.enqueue(SOURCE);
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  const output = (await app.jobs()).find((job) => job.id === id)?.output_path as string;
  fs.writeFileSync(output, "1\n00:00:00,000 --> 00:00:02,000\nUne salutation fictive.\n");
  await app.stop();
  app.completeWhileStopped(id);
  await app.start();
  return path.basename(output);
}

async function openPreview(page: Page, app: AppFixture) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page
    .getByRole("button", { name: /宁静's 工程\.srt/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
}

test("Download saves the translation under its own name, apostrophe and CJK letters included", async ({
  page,
  app,
}) => {
  const output = await finishedTranslation(app);
  await openPreview(page, app);

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Download", exact: true }).click(),
  ]);

  expect(download.suggestedFilename()).toBe(output);
});

test("Download bilingual SRT saves the file under its own name, apostrophe and CJK letters included", async ({
  page,
  app,
}) => {
  const output = await finishedTranslation(app);
  await openPreview(page, app);

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download bilingual SRT" }).click(),
  ]);

  expect(download.suggestedFilename()).toBe(`${path.parse(output).name}.bilingual.srt`);
});
