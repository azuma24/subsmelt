import { test, expect } from "./fixtures";

const PL = "PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8";
const GUIDE = "How other tools read shared notes";
const OPEN_GUIDE = "How other tools read these notes";

async function followShared(url: string, title: string) {
  const response = await fetch(`${url}/api/youtube/playlists`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: PL, title, mode: "manual", secondBrainExport: true }),
  });
  expect(response.status).toBe(201);
}

test("the Notes page opens the guide, whose copied request answers with the shared playlist", async ({ page, app }) => {
  app.youtubeListing({ id: PL, title: "Serenity talks", availability: "unlisted", playlist_count: 0, entries: [] });
  await followShared(app.url, "Serenity talks");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.url });
  await page.goto(`${app.url}/youtube?tab=notes`);
  await expect(page.getByText("Outside tools can read the notes of the 1 shared playlist.")).toBeVisible();

  const open = page.getByRole("button", { name: OPEN_GUIDE });
  await open.click();
  const guide = page.getByRole("dialog", { name: GUIDE });
  await expect(guide.getByRole("group", { name: "Shared right now" })).toContainText("Serenity talks");
  await guide
    .getByRole("button", { name: "Copy Which playlists are shared, and where the change feed stands" })
    .click();
  await expect(guide.getByRole("button", { name: /^Copied Which playlists are shared/ })).toBeVisible();

  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(`curl "${app.url}/api/youtube/notes/sync-state"`);
  const url = /^curl "(.+)"$/.exec(copied)?.[1] ?? "";
  const syncState = await (await fetch(url)).json();
  expect(syncState.selection).toEqual([{ playlistId: PL, title: "Serenity talks", folder: "Serenity talks" }]);

  await page.keyboard.press("Escape");
  await expect(guide).toHaveCount(0);
  await expect(open).toBeFocused();
});

test("on a page without the clipboard API, as over plain HTTP, Copy still puts the request on the clipboard", async ({
  page,
  app,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "clipboard", { get: () => undefined, configurable: true });
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.url });
  await page.goto(`${app.url}/youtube?tab=notes`);
  expect(await page.evaluate(() => navigator.clipboard)).toBeUndefined();
  await page.getByRole("button", { name: OPEN_GUIDE }).click();
  const guide = page.getByRole("dialog", { name: GUIDE });
  const copy = guide.getByRole("button", { name: /^Copy The folders a whole-folder copy may take/ });
  await copy.click();
  await expect(guide.getByRole("button", { name: /^Copied The folders a whole-folder copy may take/ })).toBeFocused();

  const reader = await page.context().newPage();
  await reader.goto(`${app.url}/api/health`);
  expect(await reader.evaluate(() => navigator.clipboard.readText())).toBe(
    `curl "${app.url}/api/youtube/second-brain"`,
  );
});

test("on a phone the Notes page says what Not saved means only once that filter is on; a wide screen always says it", async ({
  page,
  app,
}) => {
  const meaning = page.getByText(/^Saved notes are in the notes folder\./);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${app.url}/youtube?tab=notes`);
  await expect(meaning).toBeVisible();

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByText("Notes folder", { exact: true })).toBeVisible();
  await expect(meaning).toBeHidden();
  await page.getByRole("button", { name: "Not saved", exact: true }).click();
  await expect(meaning).toBeVisible();
});

test("from the Edit dialog the guide opens on top, and Escape or Close shuts only the guide", async ({ page, app }) => {
  app.youtubeListing({ id: PL, title: "Anchor workshops", availability: "unlisted", playlist_count: 0, entries: [] });
  await followShared(app.url, "Anchor workshops");
  await page.goto(`${app.url}/youtube?playlist=${PL}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit Anchor workshops" });
  await expect(edit.getByRole("checkbox", { name: "Share with knowledge base" })).toBeChecked();

  const open = edit.getByRole("button", { name: OPEN_GUIDE });
  const guide = page.getByRole("dialog", { name: GUIDE });
  await open.click();
  await expect(guide).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(guide).toHaveCount(0);
  await expect(edit).toBeVisible();
  await expect(open).toBeFocused();

  await open.click();
  await guide.getByRole("button", { name: "Close" }).click();
  await expect(guide).toHaveCount(0);
  await expect(edit).toBeVisible();
  await expect(open).toBeFocused();
});

test("Settings lists the shared playlists and links each to its page", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=youtube`);
  const shared = page.getByRole("group", { name: "Shared with knowledge base" });
  await expect(shared).toContainText("No playlist is followed yet.");

  app.youtubeListing({ id: PL, title: "Serenity talks", availability: "unlisted", playlist_count: 0, entries: [] });
  await followShared(app.url, "Serenity talks");
  await page.reload();
  await shared.getByRole("link", { name: "Serenity talks" }).click();
  await expect(page).toHaveURL(`${app.url}/youtube?playlist=${PL}`);
  await expect(page.getByText("Shared with knowledge base").first()).toBeVisible();
});
