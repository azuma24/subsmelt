import fs from "node:fs";
import type { Page } from "@playwright/test";
import { createApp, expect, test } from "./fixtures";
import { correctionRule, post, recordSaves, seedRule } from "./settings-helpers";

async function chooseFile(page: Page, buffer: Buffer) {
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "Import JSON" }).click(),
  ]);
  await picker.setFiles({ name: "subsmelt-corrections.json", mimeType: "application/json", buffer });
}

test("move correction lists between installations, preserving folder and rule options only", async ({
  page,
  app,
  browserName,
}) => {
  const lists = [
    {
      id: "names",
      name: "講座",
      enabled: true,
      paths: ["Shows/日本語", "YouTube/Lectures"],
      rules: [
        {
          ...correctionRule("brand", "Anchor", "AnKor"),
          caseSensitive: false,
          languages: ["jpn", "chi"],
          confirm: true,
          except: ["Shows/日本語/Intro.jpn.srt"],
        },
        { ...correctionRule("other", "Hill", "Hills"), stage: "both", enabled: false },
      ],
    },
    { id: "global", name: "All shows", enabled: false, paths: [""], rules: [] },
  ];
  expect((await post(app, { correction_rule_sets: JSON.stringify(lists) })).ok).toBe(true);
  await page.goto(`${app.url}/settings?section=corrections`);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export JSON" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("subsmelt-corrections.json");
  const bytes = fs.readFileSync(await download.path());
  expect(JSON.parse(bytes.toString())).toEqual(lists);

  const destination = await createApp(browserName);
  try {
    const target = destination.app;
    await seedRule(target);
    const before = await target.settings();
    const existing = JSON.parse(before.correction_rule_sets);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${target.url}/settings?section=corrections`);
    const saves = recordSaves(page);
    await chooseFile(page, bytes);
    const dialog = page.getByRole("dialog", { name: "Import correction lists?" });
    await expect(dialog).toContainText("講座 → Shows/日本語, YouTube/Lectures");
    await expect(dialog).toContainText("All shows → Whole library");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(saves).toEqual([]);

    await chooseFile(page, bytes);
    await dialog.getByRole("button", { name: "Import JSON" }).click();
    const expected = [...existing, ...lists];
    await expect.poll(async () => JSON.parse((await target.settings()).correction_rule_sets)).toEqual(expected);
    expect((await target.settings()).llm_connections).toEqual(before.llm_connections);
    await page.reload();
    await expect(page.getByLabel("List name").nth(1)).toHaveValue("講座");
    await chooseFile(page, bytes);
    await expect(page.getByText("These correction lists are already here.")).toBeVisible();
    expect(saves).toHaveLength(1);
  } finally {
    await destination.dispose();
  }
});

test("a fresh installation rejects an invalid file and can then import its first list", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=corrections`);
  const saves = recordSaves(page);
  await expect(page.getByRole("button", { name: "Export JSON" })).toBeDisabled();
  await chooseFile(page, Buffer.from('{"settings":{}}'));
  await expect(page.getByText("Choose a valid SubSmelt corrections JSON file.")).toBeVisible();
  expect(saves).toEqual([]);

  const list = {
    id: "first",
    name: "Terms",
    enabled: true,
    paths: ["Lessons"],
    rules: [correctionRule("r1", "Anchor", "AnKor")],
  };
  await chooseFile(page, Buffer.from(JSON.stringify([list])));
  await page.getByRole("dialog").getByRole("button", { name: "Import JSON" }).click();
  await expect.poll(async () => JSON.parse((await app.settings()).correction_rule_sets)).toEqual([list]);
  await expect(page.getByRole("button", { name: "Export JSON" })).toBeEnabled();

  await chooseFile(page, Buffer.from(JSON.stringify([{ ...list, enabled: false }])));
  await expect(page.getByText(/A list or rule with the same ID/)).toBeVisible();
  expect(saves).toHaveLength(1);
  expect(JSON.parse((await app.settings()).correction_rule_sets)).toEqual([list]);
});
