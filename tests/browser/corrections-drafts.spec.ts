import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { correctionRule, correctionRules, recordSaves, seedRule, seedRules, type App } from "./settings-helpers";

async function openCorrectionsFromStt(page: Page, app: App) {
  await page.goto(`${app.url}/settings?section=stt`);
  await page
    .getByRole("link", { name: /Corrections/ })
    .first()
    .click();
  await expect(page.getByLabel("Find", { exact: true }).first()).toHaveValue("Serenity");
}

test("Back with a rule's Find emptied and still focused says it was not saved, and sends nothing", async ({
  page,
  app,
}) => {
  await seedRule(app);
  await openCorrectionsFromStt(page, app);
  const saves = recordSaves(page);
  await page.getByLabel("Find", { exact: true }).first().fill("");
  await page.goBack();
  await expect(page.getByText(/^Save failed: .*the wrong word is empty/)).toBeVisible();
  await delay(500);
  expect(saves).toEqual([]);
  expect(await correctionRules(app)).toEqual([["Serenity", "Sereniti"]]);
});

test("Back with an add-row pair the list refuses, still focused, says it was not saved, and sends nothing", async ({
  page,
  app,
}) => {
  await seedRule(app);
  await openCorrectionsFromStt(page, app);
  const saves = recordSaves(page);
  await page.getByLabel("Wrong word", { exact: true }).fill("Sereniti");
  await page.getByLabel("Correct word", { exact: true }).fill("Serenity");
  await page.goBack();
  await expect(page.getByText(/^Save failed: .*keep changing each other's results/)).toBeVisible();
  await delay(500);
  expect(saves).toEqual([]);
  expect(await correctionRules(app)).toEqual([["Serenity", "Sereniti"]]);
});

test("a rule typed in while another tab deletes it is not brought back, and the other tab's edits stay", async ({
  page,
  app,
}) => {
  await seedRules(app, [
    correctionRule("r1", "Serenity", "Sereniti"),
    correctionRule("r2", "Anchor", "AnKor"),
    correctionRule("r3", "Kappa", "Cappa"),
  ]);
  await page.goto(`${app.url}/settings?section=corrections`);
  const saves = recordSaves(page);
  const find = page.getByLabel("Find", { exact: true }).nth(1);
  await expect(find).toHaveValue("Anchor");
  await find.click();
  await find.pressSequentially("age", { delay: 10 });
  await seedRules(app, [correctionRule("r1", "Serenity", "Sereniti"), correctionRule("r3", "Kappa", "Kapa")]);
  const refetched = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/settings" && response.request().method() === "GET",
  );
  expect((await fetch(`${app.url}/api/scan`, { method: "POST" })).ok).toBe(true);
  await refetched;
  await expect(page.getByLabel("Find", { exact: true })).toHaveCount(2);
  await expect(page.getByText(/"Anchorage" was not saved: it was deleted/)).toBeVisible();
  await delay(800);
  expect(saves).toEqual([]);
  expect(await correctionRules(app)).toEqual([
    ["Serenity", "Sereniti"],
    ["Kappa", "Kapa"],
  ]);
});

test("the Library drawer shows its Save bar while a rule's Find is typed, and Save keeps the typing", async ({
  page,
  app,
}) => {
  await seedRule(app);
  app.addSubtitle("Drawer example.en.srt");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page
    .getByRole("button", { name: /Drawer example\.en\.srt/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  const find = page.getByLabel("Find", { exact: true }).first();
  await expect(find).toHaveValue("Serenity");
  await find.click();
  await find.pressSequentially("X", { delay: 10 });
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Save rules" }).click();
  await expect.poll(() => correctionRules(app)).toEqual([["SerenityX", "Sereniti"]]);
});

test("Enter that ends an IME composition in the add row does not add the rule", async ({ page, app }) => {
  await seedRule(app);
  await page.goto(`${app.url}/settings?section=corrections`);
  const saves = recordSaves(page);
  const find = page.getByLabel("Wrong word", { exact: true });
  await find.fill("かっぱ");
  await find.evaluate((input) =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })),
  );
  await delay(800);
  expect(saves).toEqual([]);
  await expect(find).toHaveValue("かっぱ");
  await find.press("Enter");
  await expect
    .poll(() => correctionRules(app))
    .toEqual([
      ["Serenity", "Sereniti"],
      ["かっぱ", ""],
    ]);
});
