import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

test.use({ timezoneId: "UTC" });

const PL = "PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8";
const DAY_MS = 86_400_000;
const today = new Date(new Date().toISOString().slice(0, 10));
const firstOfMonth = (monthsBack: number) =>
  new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - monthsBack, 1));
const isoDate = (date: Date) => date.toISOString().slice(0, 10);
const monthName = (date: Date) =>
  new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(date);

const video = (n: number, posted: Date) => ({
  id: `vid${String(n).padStart(8, "0")}`,
  title: `Video ${n}`,
  channel: "Ada",
  duration: 600,
  timestamp: posted.getTime() / 1000,
});
// Five posted today, then older ones posted a few days into the month three months back.
const recent = Array.from({ length: 5 }, (_, i) => video(i + 1, today));
const olderMonth = firstOfMonth(3);
const older = (count: number) =>
  Array.from({ length: count }, (_, i) => video(i + 100, new Date(olderMonth.getTime() + 3 * DAY_MS)));

interface Summary {
  backfill: { kind: string; date?: string };
  counts: { byStatus: Record<string, number> };
}

async function api(url: string, method = "GET", body?: unknown) {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return response.json();
}

const summaryOf = async (base: string): Promise<Summary | undefined> =>
  (await api(`${base}/api/youtube/playlists`)).playlists[0];

async function follow(base: string, fields: object, ready: (s: Summary) => boolean) {
  await api(`${base}/api/youtube/playlists`, "POST", { url: PL, title: "AI", ...fields });
  await expect
    .poll(async () => {
      const summary = await summaryOf(base);
      return summary !== undefined && ready(summary);
    })
    .toBe(true);
}

async function openEdit(page: Page, base: string) {
  await page.goto(`${base}/youtube?playlist=${PL}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  return page.getByRole("dialog", { name: "Edit AI" });
}

async function pickMonth(page: Page, from: Date, to: Date) {
  await page.getByRole("button", { name: monthName(from), exact: true }).click();
  for (let year = from.getUTCFullYear(); year > to.getUTCFullYear(); year--)
    await page.getByRole("button", { name: "Previous year" }).click();
  await page.getByRole("button", { name: new RegExp(`^${monthName(to)},`) }).click();
}

test("editing the filter asks to confirm only a choice that can release many videos, and only that choice", async ({
  page,
  app,
}) => {
  const entries = [...recent, ...older(150)];
  app.youtubeListing({ id: PL, title: "AI", availability: "unlisted", playlist_count: entries.length, entries });
  const lastMonth = firstOfMonth(1);
  await follow(
    app.url,
    { mode: "manual", backfill: { kind: "posted_since", date: isoDate(lastMonth) } },
    (s) => s.counts.byStatus.skipped === 150,
  );
  const dialog = await openEdit(page, app.url);
  const confirm = dialog.getByRole("checkbox", { name: /^Yes, download/ });
  const save = dialog.getByRole("button", { name: "Save", exact: true });

  await dialog.getByRole("button", { name: monthName(lastMonth), exact: true }).click();
  await expect(page.getByRole("button", { name: `${monthName(firstOfMonth(0))}, 5 videos` })).toBeVisible();
  await page.keyboard.press("Escape");

  await pickMonth(page, lastMonth, firstOfMonth(0));
  await expect(confirm).toHaveCount(0);
  await expect(save).toBeEnabled();

  await pickMonth(page, firstOfMonth(0), olderMonth);
  await expect(dialog.getByText("Yes, download up to 150 skipped videos now")).toBeVisible();
  await expect(save).toBeDisabled();
  await confirm.check();
  await expect(save).toBeEnabled();

  await dialog.getByRole("button", { name: "All", exact: true }).click();
  await expect(confirm).not.toBeChecked();
  await expect(save).toBeDisabled();
  await confirm.check();
  await save.click();
  await expect.poll(async () => (await summaryOf(app.url))?.backfill).toEqual({ kind: "all" });
});

test("an unrelated edit keeps a cutoff saved for the middle of a month", async ({ page, app }) => {
  const entries = [...recent, ...older(20)];
  app.youtubeListing({ id: PL, title: "AI", availability: "unlisted", playlist_count: entries.length, entries });
  const midMonth = isoDate(new Date(firstOfMonth(1).getTime() + 14 * DAY_MS));
  await follow(
    app.url,
    { mode: "manual", backfill: { kind: "posted_since", date: midMonth } },
    (s) => s.counts.byStatus.skipped === 20,
  );
  const dialog = await openEdit(page, app.url);
  await dialog.getByRole("checkbox", { name: "Enable for knowledge base" }).check();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await summaryOf(app.url)).toMatchObject({
    backfill: { kind: "posted_since", date: midMonth },
    counts: { byStatus: { new: 5, skipped: 20 } },
  });
});

test("Undo after a filter change skips the videos it released again and leaves a running download alone", async ({
  page,
  app,
}) => {
  const entries = [...recent, ...older(20)];
  app.youtubeListing({ id: PL, title: "AI", availability: "unlisted", playlist_count: entries.length, entries });
  const lastMonth = { kind: "posted_since", date: isoDate(firstOfMonth(1)) };
  await follow(app.url, { backfill: lastMonth }, (s) => s.counts.byStatus.downloading === 1);
  const dialog = await openEdit(page, app.url);
  await dialog.getByRole("button", { name: "All", exact: true }).click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();

  const banner = page.getByRole("status").filter({ hasText: "are queued because" });
  await expect(banner).toContainText(
    "20 videos are queued because Videos already in the playlist changed to All. Videos already downloading keep going.",
  );
  expect((await summaryOf(app.url))?.counts.byStatus).toMatchObject({ downloading: 1, queued: 24 });
  await banner.getByRole("button", { name: "Undo" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Undone. 20 videos are skipped again.")).toBeVisible();
  await expect(banner).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /^AI\b/, level: 2 })).toBeFocused();
  expect(await summaryOf(app.url)).toMatchObject({
    backfill: lastMonth,
    counts: { byStatus: { downloading: 1, queued: 4, skipped: 20 } },
  });
});

test("on a manual playlist the Undo banner says the released videos wait, and Dismiss keeps them", async ({
  page,
  app,
}) => {
  const entries = [...recent, ...older(20)];
  app.youtubeListing({ id: PL, title: "AI", availability: "unlisted", playlist_count: entries.length, entries });
  const lastMonth = { kind: "posted_since", date: isoDate(firstOfMonth(1)) };
  await follow(app.url, { mode: "manual", backfill: lastMonth }, (s) => s.counts.byStatus.skipped === 20);
  await api(`${app.url}/api/youtube/playlists/${PL}/backfill`, "POST", { backfill: { kind: "all" } });
  await page.goto(`${app.url}/youtube?playlist=${PL}`);

  const banner = page.getByRole("status").filter({ hasText: "are waiting because" });
  await expect(banner).toContainText("20 videos are waiting because Videos already in the playlist changed to All.");
  await banner.getByRole("button", { name: "Dismiss" }).focus();
  await page.keyboard.press("Enter");
  await expect(banner).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /^AI\b/, level: 2 })).toBeFocused();
  expect(await summaryOf(app.url)).toMatchObject({ backfill: { kind: "all" }, counts: { byStatus: { new: 25 } } });
  expect((await api(`${app.url}/api/youtube/playlists`)).playlists[0].undo).toBeNull();
});

test("videos whose upload date could not be checked wait under Skipped with the reason, and can be picked by hand", async ({
  page,
  app,
}) => {
  // The fake yt-dlp answers a date lookup with the playlist JSON, which holds no upload date.
  const entries = [...recent, ...older(3)];
  app.youtubeListing({ id: PL, title: "AI", availability: "unlisted", playlist_count: entries.length, entries });
  await follow(
    app.url,
    { mode: "manual", backfill: { kind: "posted_since", date: isoDate(olderMonth) } },
    (s) => s.counts.byStatus.skipped === 3,
  );
  await page.goto(`${app.url}/youtube?playlist=${PL}`);
  await expect(page.getByText("3 upload dates not confirmed yet")).toBeVisible();
  await page.getByRole("tab", { name: /^Skipped/ }).click();
  await expect(page.getByText("Upload date not confirmed")).toHaveCount(3);

  await page.getByRole("checkbox", { name: "Pick Video 100" }).check();
  await page.getByRole("button", { name: "Download 1", exact: true }).click();
  await expect.poll(async () => (await summaryOf(app.url))?.counts.byStatus.skipped).toBe(2);
});
