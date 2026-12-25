import type { Page } from "@playwright/test";
import { test, expect, type AppFixture } from "./fixtures";

const ownSettings = async (app: AppFixture, folder: string) => {
  const { folders } = (await (await fetch(`${app.url}/api/folder-settings`)).json()) as {
    folders: { path: string; reviewPass: string; qualityChecks: string; transcriptCleanup: string }[];
  };
  return folders.find((entry) => entry.path === folder);
};

async function openFromPicker(page: Page, folder: string) {
  const picker = page.locator("details", { hasText: "Subfolders with their own settings" });
  if ((await picker.getAttribute("open")) === null) await picker.locator("summary").click();
  await page.getByLabel("Any folder").selectOption(folder);
  await page.getByRole("button", { name: "Open folder settings" }).click();
  return page.getByRole("dialog");
}

const chosen = (page: Page, label: string) => page.getByRole("dialog").getByLabel(label).locator("option:checked");

test.beforeEach(({ app }) => {
  app.addSubtitle("Movies/film.en.srt");
  app.addSubtitle("Movies/Classics/old.en.srt");
});

test("a folder sets its own review and quality checks, its subfolder inherits them, and Settings says so", async ({
  page,
  app,
}) => {
  await page.goto(`${app.url}/settings?section=sources`);
  const movies = await openFromPicker(page, "Movies");
  await expect(chosen(page, "Translation review")).toHaveText("Same as global settings: Off");
  await movies.getByLabel("Translation review").selectOption("fix");
  await movies.getByLabel("Subtitle quality checks").selectOption("off");
  await movies.getByRole("button", { name: "Save", exact: true }).click();
  await expect(movies).toBeHidden();
  await expect.poll(async () => (await ownSettings(app, "Movies"))?.reviewPass).toBe("fix");
  expect(await ownSettings(app, "Movies")).toMatchObject({ qualityChecks: "off", transcriptCleanup: "inherit" });

  await openFromPicker(page, "Movies/Classics");
  await expect(chosen(page, "Translation review")).toHaveText("Same as Movies: Flag and fix");
  await expect(chosen(page, "Subtitle quality checks")).toHaveText("Same as Movies: Off");
  await expect(chosen(page, "Transcript Cleanup")).toHaveText("Same as global settings: Off");
  await page.keyboard.press("Escape");

  await page.goto(`${app.url}/settings?section=engine`);
  await page.getByRole("button", { name: "Advanced" }).click();
  await expect(page.getByRole("radiogroup", { name: "Translation review" })).toHaveAccessibleDescription(
    /Overridden in 1 folder \(Movies\) · Folder settings$/,
  );
  await expect(page.getByRole("checkbox", { name: /Subtitle quality checks/ })).toHaveAccessibleDescription(
    "Overridden in 1 folder (Movies) · Folder settings",
  );
  await expect(page.getByRole("checkbox", { name: /Transcript Cleanup/ })).toHaveAccessibleDescription("");
  await page.getByRole("link", { name: "Folder settings" }).first().click();
  await expect(page).toHaveURL(/section=sources/);
});

test("removing a folder's settings asks first and says what changes", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=sources`);
  const movies = await openFromPicker(page, "Movies");
  await movies.getByRole("radio", { name: /New files only/ }).check();
  await movies.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => await ownSettings(app, "Movies")).toBeTruthy();
  await expect(movies).toBeHidden();

  await openFromPicker(page, "Movies");
  await page.getByRole("button", { name: "Remove folder settings" }).click();
  const ask = page.getByRole("dialog", { name: "Remove these folder settings?" });
  await expect(ask).toContainText("This folder will follow the folder above it, or the global settings, instead.");
  await expect(ask).toContainText("Videos these settings held back may then be translated on their own.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toBeHidden();
  expect(await ownSettings(app, "Movies")).toBeTruthy();

  await page.getByRole("button", { name: "Remove folder settings" }).click();
  await ask.getByRole("button", { name: "Remove folder settings" }).click();
  await expect.poll(async () => await ownSettings(app, "Movies")).toBeUndefined();
  await expect(page.getByRole("dialog")).toBeHidden();
});
