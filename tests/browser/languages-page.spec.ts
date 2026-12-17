import path from "node:path";
import Database from "better-sqlite3";
import { test, expect } from "./fixtures";

const storedTaskIds = async (url: string) =>
  ((await (await fetch(`${url}/api/tasks`)).json()) as Array<{ id: number }>).map((task) => task.id);

test("a card names its input language and its switch state in the interface language", async ({ page, app }) => {
  await page.addInitScript(() => localStorage.setItem("i18nextLng", "de"));
  await page.goto(`${app.url}/settings/languages`);
  const card = page.getByTestId("primary-content").locator("> div").first();
  await expect(card).toContainText("French");
  await expect(card).not.toContainText("Automatic");
  await expect(card).toContainText("Automatisch");
  const switchLabel = card.locator("label:has(input[switch])");
  await expect(switchLabel).toHaveText("An");

  await switchLabel.locator("input").click();
  await expect(switchLabel).toHaveText("Aus");
});

test("Translate to lists a task's language once when its code is not in the catalog", async ({ page, app }) => {
  // A task saved before codes were standardized keeps its two-letter code.
  await app.stop();
  const database = new Database(path.join(app.directories.data, "subsmelt.db"));
  try {
    database.prepare("UPDATE tasks SET target_lang = 'German', lang_code = 'de' WHERE id = 1").run();
  } finally {
    database.close();
  }
  await app.start();

  await page.goto(`${app.url}/settings/languages`);
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  const translateTo = page.getByRole("dialog", { name: "Edit Translation" }).getByLabel("Translate to");
  const labels = await translateTo.locator("option").allTextContents();
  expect(labels.filter((label) => label.startsWith("German"))).toEqual(["German · de", "German"]);
  await expect(translateTo.locator("option:checked")).toHaveText("German · de");
});

test("a translation deleted in another tab leaves this tab's list, whether deleted or switched here", async ({
  page,
  app,
}) => {
  for (const target of ["Spanish", "Italian"]) {
    const created = await fetch(`${app.url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source_lang: "Automatic", target_lang: target, lang_code: target.slice(0, 3) }),
    });
    expect(created.ok).toBe(true);
  }
  await page.goto(`${app.url}/settings/languages`);
  const cards = page.getByTestId("primary-content").locator("> div");
  await expect(cards).toHaveCount(3);
  const [, spanishId, italianId] = await storedTaskIds(app.url);
  const deleteElsewhere = async (id: number) =>
    expect((await fetch(`${app.url}/api/tasks/${id}`, { method: "DELETE" })).ok).toBe(true);

  await deleteElsewhere(spanishId);

  const spanish = cards.filter({ hasText: "Spanish" });
  await spanish.getByRole("button", { name: "Row actions" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Translation deleted")).toBeVisible();
  await expect(page.getByText("Translation task not found")).toHaveCount(0);
  await expect(cards.filter({ hasText: "Spanish" })).toHaveCount(0);

  await deleteElsewhere(italianId);
  await cards.filter({ hasText: "Italian" }).locator("input[switch]").click();
  await expect(cards.filter({ hasText: "Italian" })).toHaveCount(0);
  await expect(page.getByText("This translation was deleted elsewhere.")).toBeVisible();
  await expect(cards).toHaveCount(1);
});

test("Settings pages load the switch stylesheet without a missing file", async ({ page, app }) => {
  const missing: string[] = [];
  page.on("response", (response) => {
    if (response.status() === 404) missing.push(new URL(response.url()).pathname);
  });
  await page.goto(`${app.url}/settings/languages`);
  await expect(page.locator("input[switch]").first()).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(missing).toEqual([]);
});
