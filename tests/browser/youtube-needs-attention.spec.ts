import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { expectDeliberateLayout } from "./layout-checks";

test.use({ timezoneId: "UTC" });

const PL = "PLserenityTalks00000000001";
/** Set to a folder to save the screenshots a person reviews; unset, the spec only asserts. */
const SHOTS = process.env.NEEDS_ATTENTION_SHOTS_DIR;

const talk = (n: number) => ({
  id: `serenity00${n}`,
  title: `Harbour talk ${n}`,
  channel: "Serenity",
  duration: 600,
  timestamp: Date.parse("2026-11-30T00:00:00Z") / 1000,
});

async function call(method: string, url: string, body?: unknown) {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

test("a Needs attention chip opens the tab, each failed row says what to do, and Retry all queues them in one go", async ({
  page,
  app,
}) => {
  const entries = [1, 2, 3, 4].map(talk);
  app.youtubeListing({
    id: PL,
    title: "Talks",
    channel: "Serenity",
    availability: "public",
    playlist_count: 4,
    entries,
  });
  // Manual, so nothing downloads behind the test until it asks.
  const followed = await call("POST", `${app.url}/api/youtube/playlists`, {
    url: PL,
    title: "Talks",
    folder: "Serenity/Talks",
    mode: "manual",
    backfill: { kind: "all" },
  });
  expect(followed.status).toBe(201);
  await expect
    .poll(async () => (await call("GET", `${app.url}/api/youtube/playlists`)).body.playlists[0]?.counts.byStatus.new)
    .toBe(4);

  // Three failures as a version before failure causes left them: only the reason's text.
  await app.stop();
  // A notes folder that exists, so the page shows no notes-folder banner above the list.
  fs.mkdirSync(path.join(app.directories.media, "Notes"), { recursive: true });
  const database = new Database(path.join(app.directories.data, "subsmelt.db"));
  try {
    const fail = database.prepare(
      "UPDATE youtube_videos SET status = 'failed', reason = ?, attempts = 4, media_path = ? WHERE video_id = ?",
    );
    const media = (n: number) => `YouTube/Serenity/Talks/Harbour talk ${n} [serenity00${n}].m4a`;
    fail.run("fetch failed", media(1), "serenity001");
    fail.run("fetch failed", media(2), "serenity002");
    fail.run(`ENOENT: no such file or directory, stat '/media/${media(3)}'`, media(3), "serenity003");
  } finally {
    database.close();
  }
  await app.start();

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/youtube`);
  await page.getByRole("button", { name: "3 Needs attention" }).click();

  await expect(page).toHaveURL(/[?&]show=bad\b/);
  await expect(page.getByRole("tab", { name: /^Needs attention/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("Couldn't reach the Whisper backend")).toHaveCount(2);
  await expect(page.getByText("The downloaded file is missing")).toBeVisible();
  await expect(page.getByText(/Stopped after 4 attempts\. SubSmelt won't try again on its own\./)).toHaveCount(3);
  await expect(page.getByText("fetch failed", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "Open Speech-to-text settings" })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(3);
  await expectDeliberateLayout(page, { touchTargets: false });
  await shot(page, "needs-attention-1280");

  // A phone opens the page as a phone, with the tab still in the link.
  await page.setViewportSize({ width: 375, height: 1400 });
  await page.reload();
  const tab = page.getByRole("tab", { name: /^Needs attention/ });
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(tab).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Retry all (3)" })).toBeVisible();
  await expectDeliberateLayout(page, { touchTargets: true, firstRow: false });
  await shot(page, "needs-attention-375");

  await page.getByRole("button", { name: "Retry all (3)" }).click();
  await expect(page.getByText("Queued 3 videos to try again.")).toBeVisible();
  await expect(page.getByText(/^Nothing needs your attention\./)).toBeVisible();
  const { body } = await call("GET", `${app.url}/api/youtube/playlists/${PL}/videos`);
  const statuses = Object.fromEntries(
    body.videos.map((video: { video_id: string; status: string }) => [video.video_id, video.status]),
  );
  expect(statuses.serenity004).toBe("new");
  for (const id of ["serenity001", "serenity002", "serenity003"])
    expect(["queued", "downloading"]).toContain(statuses[id]);
});
