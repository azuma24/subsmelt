import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

test.use({ timezoneId: "UTC" });

const LATEST = "PLserenityLatest0000000001";
const TALKS = "PLserenityTalks00000000001";
const HARBOUR = "PLanchorHarbour00000000001";
const OLD = "PLoldFollow000000000000001";
const SERENITY_ID = "UCserenity0000000000000a";
const ANCHOR_ID = "UCanchor00000000000000001";
/** Set to a folder to save the screenshots a person reviews; unset, the specs only assert. */
const SHOTS = process.env.CHANNEL_SHOTS_DIR;
const WIDTHS = [375, 1280];
const SHOT_HEIGHT = 900;

type App = { url: string; directories: { media: string; data: string }; youtubeListing: (listing: object) => void };

async function call(method: string, url: string, body?: unknown) {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function follow(app: App, id: string, title: string, folder: string, channel?: [string, string]) {
  app.youtubeListing({
    id,
    title,
    ...(channel ? { channel: channel[0], channel_id: channel[1] } : {}),
    availability: "public",
    playlist_count: 0,
    entries: [],
  });
  const followed = await call("POST", `${app.url}/api/youtube/playlists`, { url: id, title, folder, mode: "manual" });
  expect(followed.status).toBe(201);
  // The first check is what names the channel, as it did for every follow made before this version.
  await expect
    .poll(
      async () =>
        (await call("GET", `${app.url}/api/youtube/playlists`)).body.playlists.find((p: { id: string }) => p.id === id)
          ?.sync.lastCheckedAt,
    )
    .toBeTruthy();
}

function seedFile(app: App, folder: string, name: string): string {
  const dir = path.join(app.directories.media, "YouTube", ...folder.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), name);
  return path.join(dir, name);
}

/** Leaves the database as a version before channel folders did: no playlist has been placed. */
function forgetPlacements(app: App) {
  const database = new Database(path.join(app.directories.data, "subsmelt.db"));
  try {
    database.prepare("UPDATE youtube_playlist_channels SET placed_at = NULL").run();
  } finally {
    database.close();
  }
}

async function shots(page: Page, name: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const size = page.viewportSize();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: SHOT_HEIGHT });
    await page.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`), fullPage: true });
  }
  if (size) await page.setViewportSize(size);
}

test("follows made before channel folders stay put until asked, then move by a button and leave no migration UI", async ({
  page,
  app,
}) => {
  await follow(app, LATEST, "Latest", "Latest", ["Serenity", SERENITY_ID]);
  await follow(app, HARBOUR, "Harbour days", "Harbour days", ["Anchor", ANCHOR_ID]);
  await follow(app, OLD, "Old follow", "Old follow");
  const tide = seedFile(app, "Latest", "Tide talk [serenity001].m4a");
  const keel = seedFile(app, "Harbour days", "Keel talk [anchor00001].m4a");
  const old = seedFile(app, "Old follow", "Reef talk [oldfollow01].m4a");
  await app.stop();
  forgetPlacements(app);
  await app.start();

  await page.goto(`${app.url}/youtube`);
  const report = page.getByRole("status", { name: "Channel folders" });
  await expect(report.getByRole("heading", { name: "2 playlists are still in their old folders" })).toBeVisible();
  expect(fs.existsSync(tide) && fs.existsSync(keel)).toBe(true);
  await expect(page.getByRole("heading", { level: 2, name: "Anchor", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Serenity", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Channel not known yet" })).toBeVisible();
  await expect(page.getByText("Still in its old folder")).toHaveCount(3);
  await expect(page.getByText("YouTube has not named this playlist's channel yet")).toBeVisible();
  await shots(page, "report-and-grouped-list");

  await page.getByRole("button", { name: "Move into channel folder" }).first().click();
  await expect(report.getByRole("heading", { name: "1 playlist is still in its old folder" })).toBeVisible();
  expect(
    fs.existsSync(path.join(app.directories.media, "YouTube", "Anchor", "Harbour days", path.basename(keel))),
  ).toBe(true);
  expect(fs.existsSync(tide)).toBe(true);

  await report.getByRole("button", { name: "Move all into channel folders" }).click();
  await expect(report).toBeHidden();
  expect(fs.existsSync(path.join(app.directories.media, "YouTube", "Serenity", "Latest", path.basename(tide)))).toBe(
    true,
  );
  expect(fs.existsSync(tide)).toBe(false);
  // Only the playlist that cannot move keeps a line saying why; nothing else on the page is about the move.
  await expect(page.getByText("Still in its old folder")).toHaveCount(1);
  await expect(page.getByRole("button", { name: /Move (all )?into channel folder/ })).toHaveCount(0);
  await expect(page.getByText("1 playlist · YouTube/Serenity")).toBeVisible();
  expect(fs.existsSync(old)).toBe(true);
});

test("sharing is set for a whole channel from its heading, shows mixed when playlists differ, and its folder can be renamed", async ({
  page,
  app,
}) => {
  await follow(app, LATEST, "Latest", "Serenity/Latest", ["Serenity", SERENITY_ID]);
  await follow(app, TALKS, "Talks", "Serenity/Talks", ["Serenity", SERENITY_ID]);
  const tide = seedFile(app, "Serenity/Latest", "Tide talk [serenity001].m4a");

  await page.goto(`${app.url}/youtube`);
  const shareAll = page.getByRole("checkbox", { name: "Share with knowledge base" });
  await expect(shareAll).not.toBeChecked();
  await expect(page.getByText("No playlist is shared", { exact: true })).toBeVisible();
  await expect(page.getByText(/old folder/i)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Move (all )?into channel folder/ })).toHaveCount(0);
  await expect(page.getByRole("status", { name: "Channel folders" })).toHaveCount(0);

  await shareAll.focus();
  await page.keyboard.press("Space");
  await expect(page.getByText("2 playlists of Serenity are shared with the knowledge base")).toBeVisible();
  await expect(shareAll).toBeChecked();
  expect((await call("GET", `${app.url}/api/youtube/second-brain`)).body.folders).toEqual([
    "Serenity/Latest",
    "Serenity/Talks",
  ]);

  await call("PUT", `${app.url}/api/youtube/playlists/${TALKS}`, { secondBrainExport: false });
  await expect(page.getByText("Some playlists are shared. Turn on to share all.")).toBeVisible();
  expect(await shareAll.evaluate((box: HTMLInputElement) => box.indeterminate)).toBe(true);
  await shots(page, "grouped-list-mixed-sharing");

  await page.getByRole("button", { name: "Row actions" }).first().click();
  await page.getByRole("menuitem", { name: "Rename channel folder" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename the folder of Serenity" });
  await dialog.getByLabel("Channel folder").fill("serenity");
  await dialog.getByRole("button", { name: "Rename and move" }).click();
  await expect(dialog.getByRole("alert")).toContainText("differs from the old one only in case or spelling");
  await dialog.getByLabel("Channel folder").fill("Calm Seas");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.getByText("2 playlists · YouTube/Calm Seas")).toBeVisible();
  await expect
    .poll(() => fs.existsSync(path.join(app.directories.media, "YouTube", "Calm Seas", "Latest", path.basename(tide))))
    .toBe(true);
  expect(fs.existsSync(tide)).toBe(false);
});

test("a new follow is offered its channel's folder and the channel's sharing", async ({ page, app }) => {
  await follow(app, LATEST, "Latest", "Serenity/Latest", ["Serenity", SERENITY_ID]);
  await call("PUT", `${app.url}/api/youtube/channels/${SERENITY_ID}/sharing`, { shared: true });
  app.youtubeListing({
    id: TALKS,
    title: "Talks",
    channel: "Serenity",
    channel_id: SERENITY_ID,
    availability: "public",
    playlist_count: 0,
    entries: [],
  });

  await page.goto(`${app.url}/youtube`);
  await page.getByRole("button", { name: "Add playlist" }).click();
  const dialog = page.getByRole("dialog", { name: "Follow a playlist" });
  await dialog.getByLabel("Playlist link").fill(`https://www.youtube.com/playlist?list=${TALKS}`);
  await dialog.getByRole("button", { name: "Look up" }).click();
  await expect(dialog.getByLabel("Folder")).toHaveValue("Serenity/Talks");
  await expect(dialog.getByRole("checkbox", { name: "Share with knowledge base" })).toBeChecked();
  await dialog.getByRole("button", { name: "Follow playlist", exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.goto(`${app.url}/youtube`);
  await expect(page.getByText("2 playlists · YouTube/Serenity")).toBeVisible();
  await expect(page.getByText("Every playlist is shared, and so is one followed later")).toBeVisible();
});

const entry = (over: object) => ({
  playlistId: LATEST,
  title: "Latest",
  channel: "Serenity",
  from: "Latest",
  to: "Serenity/Latest",
  state: "waiting",
  wait: { code: "not_run" },
  files: 412,
  ...over,
});

test("the report shows a run in progress, and playlists a move left behind", async ({ page, app }) => {
  await follow(app, LATEST, "Latest", "Serenity/Latest", ["Serenity", SERENITY_ID]);
  const pending = [
    { playlistId: LATEST, to: "Serenity/Latest" },
    { playlistId: TALKS, to: "Serenity/Workshops" },
    { playlistId: HARBOUR, to: "Anchor/Harbour days" },
  ];
  const answer = async (report: object) => {
    await page.unroute("**/api/youtube/placement");
    await page.route("**/api/youtube/placement", (route) => route.fulfill({ json: { pending, ...report } }));
    await page.goto(`${app.url}/youtube`);
  };
  const workshops = { playlistId: TALKS, title: "Workshops", from: "Workshops", to: "Serenity/Workshops" };

  await answer({
    running: true,
    refusal: null,
    moved: ["Talks", "Harbour days"],
    entries: [entry({ state: "moving", wait: null }), entry({ ...workshops, state: "queued", wait: null })],
  });
  const report = page.getByRole("status", { name: "Channel folders" });
  await expect(report.getByRole("heading", { name: "Moving playlists into their channels' folders" })).toBeVisible();
  await expect(report).toContainText("2 playlists moved so far.");
  await expect(report.getByRole("button", { name: "Move all into channel folders" })).toBeHidden();

  await answer({
    running: false,
    refusal: null,
    moved: ["Talks"],
    entries: [
      entry({
        wait: {
          code: "stopped",
          failure: {
            state: "pending",
            path: "YouTube/Latest/Tide talk [serenity001].m4a",
            cause: { code: "missing", more: 2 },
          },
          error: null,
        },
      }),
      entry(workshops),
      entry({
        playlistId: HARBOUR,
        title: "Harbour days",
        channel: "Anchor",
        from: "Harbour days",
        to: "Anchor/Harbour days",
        wait: { code: "no_hard_links", tree: "media", path: "/media/YouTube" },
      }),
    ],
  });
  await expect(
    report.getByRole("heading", { name: "3 playlists are not in their channels' folders yet" }),
  ).toBeVisible();
  await expect(report).toContainText("Not tried: the run stopped before this playlist's turn.");
  await expect(report.getByRole("button", { name: "Move all into channel folders" })).toBeVisible();
  await expect(report.getByRole("button", { name: "Move without hard links" })).toBeVisible();
  await shots(page, "report-left-behind");

  await answer({
    running: false,
    refusal: { code: "volume_away", tree: "media", path: "/media/YouTube" },
    moved: [],
    entries: [entry({})],
  });
  await expect(page.getByRole("alert", { name: "Channel folders" })).toContainText(
    "No playlist was moved into its channel's folder",
  );
});
