import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { post } from "./settings-helpers";

const excluded = async (app: { settings: () => Promise<Record<string, string>> }) =>
  JSON.parse((await app.settings()).scan_exclude_folders || "[]") as string[];

async function openFromPicker(page: Page, folder: string) {
  await page.locator("summary", { hasText: "Subfolders with their own settings" }).click();
  await page.getByLabel("Any folder").selectOption(folder);
  await page.getByRole("button", { name: "Open folder settings" }).click();
  return page.getByRole("dialog");
}

test.beforeEach(({ app }) => {
  app.addSubtitle("Movies/film.en.srt");
  app.addSubtitle("Movies/Extras/clip.en.srt");
});

test("a nested folder can be skipped from its folder settings", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=sources`);
  const dialog = await openFromPicker(page, "Movies/Extras");

  await dialog.getByLabel("Scanned").uncheck();

  await expect.poll(() => excluded(app)).toEqual(["Movies/Extras"]);
});

test("a nested folder skipped earlier is listed and can be scanned again", async ({ page, app }) => {
  expect((await post(app, { scan_exclude_folders: JSON.stringify(["Movies/Extras"]) })).ok).toBe(true);
  await page.goto(`${app.url}/settings?section=sources`);
  await page.locator("summary", { hasText: "Subfolders with their own settings" }).click();
  const row = page.getByRole("listitem").filter({ hasText: "Movies/Extras" });
  await expect(row).toContainText("Not scanned");

  await row.getByRole("button", { name: "Folder settings" }).click();
  const scanned = page.getByRole("dialog").getByLabel("Scanned");
  await expect(scanned).not.toBeChecked();
  await scanned.check();

  await expect.poll(() => excluded(app)).toEqual([]);
});

test("a folder inside a skipped folder says which folder skips it", async ({ page, app }) => {
  expect((await post(app, { scan_exclude_folders: JSON.stringify(["Movies"]) })).ok).toBe(true);
  await page.goto(`${app.url}/settings?section=sources`);
  const dialog = await openFromPicker(page, "Movies/Extras");

  await expect(dialog.getByLabel("Scanned")).toBeDisabled();
  await expect(dialog.getByLabel("Scanned")).not.toBeChecked();
  await expect(dialog).toContainText("Movies is skipped");
});
