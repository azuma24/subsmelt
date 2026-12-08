import { test, expect } from "./fixtures";

const storedTask = async (url: string) =>
  ((await (await fetch(`${url}/api/tasks`)).json()) as Array<{ id: number; target_lang: string }>).find(
    (task) => task.id === 1,
  );

test("changing a translation's language asks first, and Cancel keeps the old language", async ({ page, app }) => {
  await page.goto(`${app.url}/settings/languages`);
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  const editor = page.getByRole("dialog", { name: "Edit Translation" });
  await editor.getByLabel("Translate to").selectOption({ label: "German" });
  await editor.getByRole("button", { name: "Save", exact: true }).click();

  const ask = page.getByRole("dialog", { name: "Change the language?" });
  await expect(ask).toContainText("from French to German");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect((await storedTask(app.url))?.target_lang).toBe("French");

  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Change the language?" })
    .getByRole("button", { name: "Change language" })
    .click();
  await expect.poll(async () => (await storedTask(app.url))?.target_lang).toBe("German");
});

test("saving a translation without changing its language does not ask", async ({ page, app }) => {
  await page.goto(`${app.url}/settings/languages`);
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  const editor = page.getByRole("dialog", { name: "Edit Translation" });
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Change the language?" })).toHaveCount(0);
});
