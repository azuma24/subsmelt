import fs from "node:fs";
import type { Page } from "@playwright/test";
import { test, expect, type AppFixture } from "./fixtures";

const ODD_FOLDER = "Sea + 100% 海";

function addDated(app: AppFixture, name: string, date: string): void {
  app.addSubtitle(name);
  fs.utimesSync(`${app.directories.media}/${name}`, new Date(date), new Date(date));
}

function seed(app: AppFixture): void {
  addDated(app, "Serenity/Alpha.srt", "2026-03-01");
  addDated(app, "Serenity/Beta.srt", "2026-01-01");
  addDated(app, `${ODD_FOLDER}/Gamma.srt`, "2026-06-01");
  addDated(app, `${ODD_FOLDER}/Delta.srt`, "2026-02-01");
}

const sortControl = (page: Page) => page.getByRole("combobox", { name: "Sort files" });

async function openFolder(page: Page, folder: string): Promise<void> {
  const entry = page.getByRole("navigation", { name: "Folders" }).getByTitle(folder, { exact: true });
  await entry.click();
  await expect(entry).toHaveAttribute("aria-current", "true");
}

async function fileOrder(page: Page, names: RegExp): Promise<(string | undefined)[]> {
  const rows = page.getByRole("button", { name: names });
  await expect(rows).toHaveCount(2);
  return (await rows.allTextContents()).map((text) => text.match(names)?.[0]);
}

test("each folder keeps the sort picked in it, across folders, a reload and a new tab", async ({ page, app }) => {
  seed(app);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);

  await openFolder(page, "Serenity");
  await sortControl(page).selectOption({ label: "Name: Z–A" });
  await openFolder(page, ODD_FOLDER);
  await expect(sortControl(page)).toHaveValue("name-asc");
  await sortControl(page).selectOption({ label: "Date modified: oldest first" });
  expect(await fileOrder(page, /Gamma|Delta/)).toEqual(["Delta", "Gamma"]);

  await openFolder(page, "Serenity");
  await expect(sortControl(page)).toHaveValue("name-desc");
  expect(await fileOrder(page, /Alpha|Beta/)).toEqual(["Beta", "Alpha"]);

  await page.reload();
  await expect(sortControl(page)).toHaveValue("name-desc");

  const tab = await page.context().newPage();
  await tab.goto(`${app.url}/?status=all&folder=${encodeURIComponent(ODD_FOLDER)}`);
  await expect(sortControl(tab)).toHaveValue("date-asc");
  expect(await fileOrder(tab, /Gamma|Delta/)).toEqual(["Delta", "Gamma"]);
  await tab.goto(`${app.url}/?status=all&folder=Serenity`);
  await expect(sortControl(tab)).toHaveValue("name-desc");

  await openFolder(tab, "All files");
  await expect(sortControl(tab)).toHaveValue("name-asc");
});

test("a link that names a sort shows that sort without replacing the folder's own", async ({ page, app }) => {
  seed(app);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all&folder=Serenity`);
  await sortControl(page).selectOption({ label: "Name: Z–A" });

  await page.goto(`${app.url}/?status=all&folder=Serenity&sort=date-desc`);
  await expect(sortControl(page)).toHaveValue("date-desc");
  expect(await fileOrder(page, /Alpha|Beta/)).toEqual(["Alpha", "Beta"]);

  await page.goto(`${app.url}/?status=all&folder=Serenity`);
  await expect(sortControl(page)).toHaveValue("name-desc");
});

test("with browser storage off, a picked sort still applies and the page keeps working", async ({ page, app }) => {
  seed(app);
  await page.addInitScript(() => {
    const refuse = () => {
      throw new DOMException("storage is off", "SecurityError");
    };
    Storage.prototype.getItem = refuse;
    Storage.prototype.setItem = refuse;
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all&folder=Serenity`);
  await sortControl(page).selectOption({ label: "Name: Z–A" });
  expect(await fileOrder(page, /Alpha|Beta/)).toEqual(["Beta", "Alpha"]);
  await page.reload();
  await expect(sortControl(page)).toHaveValue("name-desc");
});
