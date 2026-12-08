import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { test, expect, type AppFixture } from "./fixtures";
import { correctionRule, post, saveStatus, trapServer } from "./settings-helpers";

type Connection = { id: string; label: string; endpoint: string; apiKey: string };
type Rule = { id: string; find: string; replace: string };
type List = { id: string; name: string; paths: string[]; rules: Rule[] };

/** What the server stored, keys included: GET shows them redacted. */
const stored = (app: AppFixture, key: string) =>
  JSON.parse(JSON.parse(fs.readFileSync(path.join(app.directories.config, "config.json"), "utf8")).settings[key]);
const storedConnections = (app: AppFixture) => stored(app, "llm_connections") as Connection[];
const storedLists = (app: AppFixture) =>
  (stored(app, "correction_rule_sets") as List[]).map(
    (list) => `${list.name}: ${list.rules.map((rule) => `${rule.find}>${rule.replace}`).join(" | ")}`,
  );

const CHANGED_ELSEWHERE = "Changed in another tab or by another device; reloaded";
const THREE = [
  correctionRule("r1", "Serenity", "Sereniti"),
  correctionRule("r2", "Anchor", "AnKor"),
  correctionRule("r3", "Kappa", "Cappa"),
];
const seedLists = async (app: AppFixture, rules: object[]) =>
  expect(
    (
      await post(app, {
        correction_rule_sets: JSON.stringify([{ id: "l1", name: "Names", enabled: true, paths: [""], rules }]),
      })
    ).ok,
  ).toBe(true);

async function openSettings(page: Page, app: AppFixture, section: string) {
  await page.goto(`${app.url}/settings?section=${section}`);
  await expect(page.getByTestId("primary-content")).toBeVisible();
}

test("P5: a rename in a stale tab keeps the connection and key added in another tab", async ({
  page: stale,
  context,
  app,
}) => {
  await openSettings(stale, app, "llm");
  await expect(stale.getByLabel("Connection name", { exact: true })).toHaveValue("Browser connection");

  const other = await context.newPage();
  await openSettings(other, app, "llm");
  await other.getByRole("button", { name: "+ Add connection" }).click();
  await expect.poll(() => storedConnections(app).length).toBe(2);
  const addedKey = other.getByLabel("API key (optional)", { exact: true }).last();
  await addedKey.fill("added-elsewhere-secret");
  await addedKey.press("Enter");
  await expect.poll(() => storedConnections(app)[1].apiKey).toBe("added-elsewhere-secret");
  const added = storedConnections(app)[1];

  await stale.getByLabel("Connection name", { exact: true }).fill("Renamed in the stale tab");
  await expect(saveStatus(stale, "Saved")).toBeVisible();
  await expect
    .poll(() => storedConnections(app).map((connection) => [connection.label, connection.apiKey]))
    .toEqual([
      ["Renamed in the stale tab", ""],
      [added.label, "added-elsewhere-secret"],
    ]);
  await expect(stale.getByText(added.label, { exact: true })).toBeVisible();
});

test("a key typed for a new address in a stale tab is saved with it, beside a connection added elsewhere", async ({
  page: stale,
  context,
  app,
}) => {
  const [first] = storedConnections(app);
  expect((await post(app, { llm_connections: JSON.stringify([{ ...first, apiKey: "browser-secret" }]) })).ok).toBe(
    true,
  );
  await openSettings(stale, app, "llm");
  const endpoint = stale.getByLabel("Endpoint", { exact: true });
  await endpoint.fill("http://127.0.0.2:9/v1");
  await endpoint.press("Enter");
  const key = stale.getByLabel("Enter the API key for the new address", { exact: true });
  await expect(key).toBeVisible();

  const other = await context.newPage();
  await openSettings(other, app, "llm");
  await other.getByRole("button", { name: "+ Add connection" }).click();
  await expect.poll(() => storedConnections(app).length).toBe(2);
  const added = storedConnections(app)[1];

  await key.fill("new-server-secret");
  await key.press("Enter");
  await expect(saveStatus(stale, "Saved")).toBeVisible();
  await expect
    .poll(() => storedConnections(app).map((connection) => [connection.endpoint, connection.apiKey]))
    .toEqual([
      ["http://127.0.0.2:9/v1", "new-server-secret"],
      [added.endpoint, ""],
    ]);
});

test("the same connection renamed in two tabs shows the notice, keeps the draft, and saves it only when asked", async ({
  page: stale,
  context,
  app,
}) => {
  await openSettings(stale, app, "llm");
  const other = await context.newPage();
  await openSettings(other, app, "llm");
  await other.getByLabel("Connection name", { exact: true }).fill("Named elsewhere");
  await expect.poll(() => storedConnections(app)[0].label).toBe("Named elsewhere");

  const name = stale.getByLabel("Connection name", { exact: true });
  await name.fill("Named here");
  await expect(stale.getByRole("alert").filter({ hasText: CHANGED_ELSEWHERE })).toBeVisible();
  await expect(saveStatus(stale, "Not saved")).toBeVisible();
  await expect(name).toHaveValue("Named here");
  expect(storedConnections(app)[0].label).toBe("Named elsewhere");

  await stale.getByRole("button", { name: "Save mine" }).click();
  await expect(saveStatus(stale, "Saved")).toBeVisible();
  expect(storedConnections(app)[0].label).toBe("Named here");
});

test("K3: a rule saved from a stale tab brings back no deleted rule and undoes no other change", async ({
  page: stale,
  context,
  app,
}) => {
  await seedLists(app, THREE);
  await openSettings(stale, app, "corrections");
  await expect(stale.getByLabel("Replace with", { exact: true }).first()).toHaveValue("Sereniti");

  const other = await context.newPage();
  await openSettings(other, app, "corrections");
  await other.getByRole("button", { name: "Delete rule Kappa" }).click();
  await expect.poll(() => storedLists(app)).toEqual(["Names: Serenity>Sereniti | Anchor>AnKor"]);
  const otherReplace = other.getByLabel("Replace with", { exact: true }).nth(1);
  await otherReplace.fill("Elsewhere");
  await otherReplace.press("Enter");
  const otherName = other.getByLabel("List name");
  await otherName.fill("Names elsewhere");
  await otherName.press("Enter");
  await expect.poll(() => storedLists(app)).toEqual(["Names elsewhere: Serenity>Sereniti | Anchor>Elsewhere"]);

  const replace = stale.getByLabel("Replace with", { exact: true }).first();
  await replace.fill("Mine");
  await stale.getByLabel("List name").click();
  await expect(saveStatus(stale, "Saved")).toBeVisible();
  await expect.poll(() => storedLists(app)).toEqual(["Names elsewhere: Serenity>Mine | Anchor>Elsewhere"]);
  await expect(stale.getByLabel("Find", { exact: true })).toHaveCount(2);
});

test("K5: an invalid draft fixed after a refetch brings back no rule deleted in another tab", async ({
  page: stale,
  context,
  app,
}) => {
  await seedLists(app, THREE);
  await openSettings(stale, app, "corrections");
  const find = stale.getByLabel("Find", { exact: true }).first();
  await expect(find).toHaveValue("Serenity");
  await find.fill("");
  await find.press("Enter");
  await expect(stale.getByText(/Fix .* before saving/)).toBeVisible();

  const other = await context.newPage();
  await openSettings(other, app, "corrections");
  await other.getByRole("button", { name: "Delete rule Kappa" }).click();
  const otherReplace = other.getByLabel("Replace with", { exact: true }).nth(1);
  await otherReplace.fill("Elsewhere");
  await otherReplace.press("Enter");
  await expect.poll(() => storedLists(app)).toEqual(["Names: Serenity>Sereniti | Anchor>Elsewhere"]);

  const refetched = stale.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/settings" && response.request().method() === "GET",
  );
  expect((await fetch(`${app.url}/api/scan`, { method: "POST" })).ok).toBe(true);
  await refetched;
  await expect(stale.getByLabel("Find", { exact: true })).toHaveCount(2);

  await find.fill("Serenity2");
  await find.press("Enter");
  await expect(saveStatus(stale, "Saved")).toBeVisible();
  await expect.poll(() => storedLists(app)).toEqual(["Names: Serenity2>Sereniti | Anchor>Elsewhere"]);
});

test("K3 without a refetch, as K5 does it: an invalid draft fixed in a stale tab brings back nothing", async ({
  page: stale,
  context,
  app,
}) => {
  await seedLists(app, THREE);
  await openSettings(stale, app, "corrections");
  const find = stale.getByLabel("Find", { exact: true }).first();
  await expect(find).toHaveValue("Serenity");
  await find.fill("");
  await find.press("Enter");

  const other = await context.newPage();
  await openSettings(other, app, "corrections");
  await other.getByRole("button", { name: "Delete rule Kappa" }).click();
  await expect.poll(() => storedLists(app)).toEqual(["Names: Serenity>Sereniti | Anchor>AnKor"]);

  await find.fill("Serenity2");
  await find.press("Enter");
  await expect(saveStatus(stale, "Saved")).toBeVisible();
  await expect.poll(() => storedLists(app)).toEqual(["Names: Serenity2>Sereniti | Anchor>AnKor"]);
});

test("a rule edited in a stale tab but deleted in another shows the notice, keeps the draft, and Discard takes the other tab's lists", async ({
  page: stale,
  context,
  app,
}) => {
  await seedLists(app, THREE);
  await openSettings(stale, app, "corrections");
  await expect(stale.getByLabel("Replace with", { exact: true }).nth(2)).toHaveValue("Cappa");

  const other = await context.newPage();
  await openSettings(other, app, "corrections");
  await other.getByRole("button", { name: "Delete rule Kappa" }).click();
  await expect.poll(() => storedLists(app)).toEqual(["Names: Serenity>Sereniti | Anchor>AnKor"]);

  const replace = stale.getByLabel("Replace with", { exact: true }).nth(2);
  await replace.fill("Kapa");
  await replace.press("Enter");
  await expect(stale.getByRole("alert").filter({ hasText: CHANGED_ELSEWHERE }).first()).toBeVisible();
  await expect(stale.getByLabel("Replace with", { exact: true }).nth(2)).toHaveValue("Kapa");
  expect(storedLists(app)).toEqual(["Names: Serenity>Sereniti | Anchor>AnKor"]);

  await stale.getByRole("button", { name: "Discard mine" }).first().click();
  await expect(stale.getByLabel("Find", { exact: true })).toHaveCount(2);
  await expect(stale.getByRole("alert").filter({ hasText: CHANGED_ELSEWHERE })).toHaveCount(0);
  expect(storedLists(app)).toEqual(["Names: Serenity>Sereniti | Anchor>AnKor"]);
});

test("the Library drawer saves a rule from a stale tab without undoing a rule added in another tab", async ({
  page: stale,
  context,
  app,
}) => {
  await seedLists(app, [THREE[0]]);
  app.addSubtitle("Drawer example.en.srt");
  await stale.setViewportSize({ width: 1280, height: 900 });
  await stale.goto(`${app.url}/?status=all`);
  await stale
    .getByRole("button", { name: /Drawer example\.en\.srt/ })
    .first()
    .click();
  await stale.getByRole("button", { name: "Edit", exact: true }).first().click();
  const replace = stale.getByLabel("Replace with", { exact: true }).first();
  await expect(replace).toHaveValue("Sereniti");

  const other = await context.newPage();
  await openSettings(other, app, "corrections");
  await other.getByLabel("Wrong word", { exact: true }).fill("Anchor");
  await other.getByLabel("Correct word", { exact: true }).fill("AnKor");
  await other.getByLabel("Correct word", { exact: true }).press("Enter");
  await expect.poll(() => storedLists(app)).toEqual(["Names: Serenity>Sereniti | Anchor>AnKor"]);

  await replace.fill("Mine");
  await stale.getByRole("button", { name: "Save rules" }).click();
  await expect.poll(() => storedLists(app)).toEqual(["Names: Serenity>Mine | Anchor>AnKor"]);
});

test("the Fix dialog saves its rule from a stale tab without undoing a rename made in another tab", async ({
  page: stale,
  context,
  app,
}) => {
  await seedLists(app, [THREE[0]]);
  const id = await app.enqueue("Fix example.srt");
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  const output = (await app.jobs()).find((job) => job.id === id)?.output_path as string;
  fs.writeFileSync(output, "1\n00:00:00,000 --> 00:00:02,000\nUne salutation fictive.\n");
  await app.stop();
  app.completeWhileStopped(id);
  await app.start();

  await stale.setViewportSize({ width: 1280, height: 900 });
  await stale.goto(`${app.url}/?status=all`);
  await stale
    .getByRole("button", { name: /Fix example\.srt/ })
    .first()
    .click();
  await stale.getByRole("button", { name: "Preview", exact: true }).first().click();
  await stale.getByRole("button", { name: "Fix a word…" }).click();
  const dialog = stale.getByRole("dialog").filter({ hasText: "Fix a word" });

  const other = await context.newPage();
  await openSettings(other, app, "corrections");
  const otherName = other.getByLabel("List name");
  await otherName.fill("Names elsewhere");
  await otherName.press("Enter");
  await expect.poll(() => storedLists(app)).toEqual(["Names elsewhere: Serenity>Sereniti"]);

  await dialog.getByLabel("Wrong word", { exact: true }).fill("greeting");
  await dialog.getByLabel("Correct word", { exact: true }).fill("welcome");
  await dialog.getByRole("button", { name: /^(Fix \d+ files?|Save the rule)$/ }).click();
  await expect.poll(() => storedLists(app)).toEqual(["Names elsewhere: Serenity>Sereniti | greeting>welcome"]);
});

test("a key typed over a saved key in a stale tab is saved, beside a connection added elsewhere", async ({
  page: stale,
  app,
}) => {
  const [first] = storedConnections(app);
  expect((await post(app, { llm_connections: JSON.stringify([{ ...first, apiKey: "old-secret" }]) })).ok).toBe(true);
  await openSettings(stale, app, "llm");
  await expect(stale.getByLabel("Connection name", { exact: true })).toHaveValue("Browser connection");

  const shown = JSON.parse((await app.settings()).llm_connections) as Connection[];
  const added = { ...shown[0], id: "other", label: "Added elsewhere", apiKey: "", order: 1 };
  expect((await post(app, { llm_connections: JSON.stringify([...shown, added]) })).ok).toBe(true);

  const key = stale.getByLabel(/API key/).first();
  await key.fill("typed-new-secret");
  await key.press("Enter");
  await expect(saveStatus(stale, "Saved")).toBeVisible();
  await expect
    .poll(() => storedConnections(app).map((connection) => [connection.label, connection.apiKey]))
    .toEqual([
      ["Browser connection", "typed-new-secret"],
      ["Added elsewhere", ""],
    ]);
});

test("a key typed in a stale tab is held, not sent to an address changed elsewhere, and Save mine keeps it with its own address", async ({
  page: stale,
  app,
}) => {
  const trap = await trapServer();
  try {
    await openSettings(stale, app, "llm");
    const endpoint = stale.getByLabel("Endpoint", { exact: true }).first();
    const typedFor = await endpoint.inputValue();
    const shown = JSON.parse((await app.settings()).llm_connections) as Connection[];
    expect(
      (await post(app, { llm_connections: JSON.stringify([{ ...shown[0], endpoint: `${trap.url}/v1` }]) })).ok,
    ).toBe(true);

    const key = stale.getByLabel(/API key/).first();
    await key.fill("typed-for-first-server");
    await key.press("Enter");
    await expect(stale.getByRole("alert").filter({ hasText: CHANGED_ELSEWHERE })).toBeVisible();
    expect(storedConnections(app).map((connection) => [connection.endpoint, connection.apiKey])).toEqual([
      [`${trap.url}/v1`, ""],
    ]);
    await expect(endpoint).toHaveValue(typedFor);

    await stale.getByRole("button", { name: "Save mine" }).click();
    await expect(saveStatus(stale, "Saved")).toBeVisible();
    expect(storedConnections(app).map((connection) => [connection.endpoint, connection.apiKey])).toEqual([
      [typedFor, "typed-for-first-server"],
    ]);
    expect(trap.hits).toEqual([]);
  } finally {
    await trap.close();
  }
});

/** Holds the page's first settings save until the returned release is called, and counts every save. */
async function holdFirstSave(page: Page) {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const saves: string[] = [];
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    saves.push(route.request().postData() ?? "");
    if (saves.length === 1) await released;
    await route.continue();
  });
  return { release, saves };
}

async function editReplace(page: Page, index: number, value: string) {
  const replace = page.getByLabel("Replace with", { exact: true }).nth(index);
  await replace.fill(value);
  await replace.press("Enter");
}

test("a second rule edit queued behind a save refused as changed elsewhere does not undo the other tab's delete", async ({
  page: stale,
  app,
}) => {
  await seedLists(app, THREE);
  await openSettings(stale, app, "corrections");
  await expect(stale.getByLabel("Replace with", { exact: true }).nth(2)).toHaveValue("Cappa");
  const { release, saves } = await holdFirstSave(stale);

  await editReplace(stale, 2, "Kapa");
  await expect.poll(() => saves.length).toBe(1);
  await editReplace(stale, 0, "Mine");
  const deleted = JSON.stringify([{ id: "l1", name: "Names", enabled: true, paths: [""], rules: THREE.slice(0, 2) }]);
  expect((await post(app, { correction_rule_sets: deleted })).ok).toBe(true);
  release();

  await expect(stale.getByRole("alert").filter({ hasText: CHANGED_ELSEWHERE }).first()).toBeVisible();
  await stale.waitForLoadState("networkidle");
  expect(storedLists(app)).toEqual(["Names: Serenity>Sereniti | Anchor>AnKor"]);
  await expect(stale.getByLabel("Replace with", { exact: true }).nth(2)).toHaveValue("Kapa");
});

test("a second rule edit queued behind a save refused as changed elsewhere merges with the other tab's delete", async ({
  page: stale,
  app,
}) => {
  await seedLists(app, THREE);
  await openSettings(stale, app, "corrections");
  await expect(stale.getByLabel("Replace with", { exact: true }).nth(2)).toHaveValue("Cappa");
  const { release, saves } = await holdFirstSave(stale);

  await editReplace(stale, 0, "Mine");
  await expect.poll(() => saves.length).toBe(1);
  await editReplace(stale, 1, "Mine too");
  const deleted = JSON.stringify([{ id: "l1", name: "Names", enabled: true, paths: [""], rules: THREE.slice(0, 2) }]);
  expect((await post(app, { correction_rule_sets: deleted })).ok).toBe(true);
  release();

  await expect(saveStatus(stale, "Saved")).toBeVisible();
  await stale.waitForLoadState("networkidle");
  expect(saves.map((save) => JSON.parse(save)._base_revisions?.correction_rule_sets)).not.toContain(undefined);
  expect(storedLists(app)).toEqual(["Names: Serenity>Mine | Anchor>Mine too"]);
  await expect(stale.getByLabel("Find", { exact: true })).toHaveCount(2);
});
