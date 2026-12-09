import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

test.use({ timezoneId: "UTC" });

const SERENITY = "PLserenityLatest0000000001";
const ANCHOR = "PLanchorLatest000000000001";
const listing = (id: string, channel: string) => ({
  id,
  title: "Latest",
  channel,
  availability: "public",
  playlist_count: 0,
  entries: [],
});

async function post(url: string, body: unknown) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test("a follow named Latest gets the channel's name, and its folder moves with its files from Edit", async ({
  page,
  app,
}) => {
  app.youtubeListing(listing(SERENITY, "Serenity"));
  const followed = await post(`${app.url}/api/youtube/playlists`, {
    url: SERENITY,
    title: "Latest",
    folder: "Latest",
    mode: "manual",
  });
  expect(followed.status).toBe(201);
  const oldFolder = path.join(app.directories.media, "YouTube", "Latest");
  fs.mkdirSync(oldFolder, { recursive: true });
  fs.writeFileSync(path.join(oldFolder, "Tide talk [serenity001].m4a"), "media");
  fs.mkdirSync(path.join(app.directories.media, "YouTube", "Taken"));
  fs.writeFileSync(path.join(app.directories.media, "YouTube", "Taken", "kept.txt"), "kept");

  await page.goto(`${app.url}/youtube?playlist=${SERENITY}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Latest" });
  await dialog.getByLabel("Name").fill("Serenity - Latest");
  await expect(dialog.getByText("On YouTube: Latest. Clear the name to show that title again.")).toBeVisible();

  await dialog.getByLabel("Folder").fill("Taken");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("YouTube/Taken already exists and holds files");

  await dialog.getByLabel("Folder").fill("Serenity");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByText("Move the folder?")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeHidden();
  await expect(dialog.getByText("1 file and 0 notes move to the new folder.", { exact: false })).toBeVisible();
  await expect(dialog.getByText(/\/YouTube\/Latest$/)).toBeVisible();
  await expect(dialog.getByText(/\/YouTube\/Serenity$/)).toBeVisible();
  await dialog.getByRole("button", { name: "Move folder and save" }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { level: 2, name: /Serenity - Latest/ })).toBeVisible();
  await expect(page.getByText("On YouTube: Latest")).toBeVisible();
  expect(fs.existsSync(path.join(app.directories.media, "YouTube", "Serenity", "Tide talk [serenity001].m4a"))).toBe(
    true,
  );
  expect(fs.existsSync(oldFolder)).toBe(false);
});

test("following a second Latest suggests the channel's name and refuses a folder another follow uses", async ({
  page,
  app,
}) => {
  app.youtubeListing(listing(SERENITY, "Serenity"));
  await post(`${app.url}/api/youtube/playlists`, { url: SERENITY, title: "Latest", folder: "Latest", mode: "manual" });
  app.youtubeListing(listing(ANCHOR, "Anchor"));

  await page.goto(`${app.url}/youtube`);
  await page.getByRole("button", { name: "Add playlist" }).click();
  const dialog = page.getByRole("dialog", { name: "Follow a playlist" });
  await dialog.getByLabel("Playlist link").fill(`https://www.youtube.com/playlist?list=${ANCHOR}`);
  await dialog.getByRole("button", { name: "Look up" }).click();
  await expect(dialog.getByLabel("Name")).toHaveValue("Anchor");
  await expect(dialog.getByLabel("Folder")).toHaveValue("Anchor/Latest");

  await dialog.getByLabel("Folder").fill("latest");
  await expect(dialog.getByRole("alert")).toContainText("Latest already saves into this folder");
  await expect(dialog.getByRole("button", { name: "Follow playlist", exact: true })).toBeDisabled();
});

type App = { directories: { media: string; data: string } };
const TALKS = [
  "Tide talk [serenity001].m4a",
  "Harbor talk [serenity002].m4a",
  "Reef talk [serenity003].m4a",
  "Shoal talk [serenity004].m4a",
];
const [TIDE, HARBOR, REEF, SHOAL] = TALKS as [string, string, string, string];
const youtubeDir = (app: App) => path.join(app.directories.media, "YouTube");

/** Writes the record a move of Latest to Serenity leaves when its process dies, listing the talks as they are in Latest now. */
function recordStoppedMove(app: App) {
  const files = TALKS.map((name) => {
    const { size, mtimeMs } = fs.statSync(path.join(youtubeDir(app), "Latest", name));
    return [name, size, Math.round(mtimeMs)];
  });
  const move = {
    version: 4,
    playlistId: SERENITY,
    mode: "whole",
    folder: { from: "Latest", to: "Serenity" },
    media: { from: "YouTube/Latest", to: "YouTube/Serenity" },
    notes: { from: "Latest", to: "Serenity" },
    split: { media: false, notes: false },
    videoIds: [],
    files: { media: files, notes: [], originals: [] },
  };
  const database = new Database(path.join(app.directories.data, "subsmelt.db"));
  try {
    database
      .prepare(
        `INSERT INTO youtube_folder_moves (playlist_id, source, target, move, phase, started_at)
         VALUES (?, 'Latest', 'Serenity', ?, 'moving', ?)`,
      )
      .run(SERENITY, JSON.stringify(move), new Date().toISOString());
  } finally {
    database.close();
  }
}

/** Follows Latest with four talks on disk, stops the app and records a move that renamed the first talk only. */
async function stopMidMove(app: App & { url: string; stop(): Promise<void>; youtubeListing(listing: unknown): void }) {
  app.youtubeListing(listing(SERENITY, "Serenity"));
  await post(`${app.url}/api/youtube/playlists`, { url: SERENITY, title: "Latest", folder: "Latest", mode: "manual" });
  const latest = path.join(youtubeDir(app), "Latest");
  fs.mkdirSync(latest, { recursive: true });
  for (const name of TALKS) fs.writeFileSync(path.join(latest, name), `media of ${name}`);
  await app.stop();
  recordStoppedMove(app);
  fs.mkdirSync(path.join(youtubeDir(app), "Serenity"));
  fs.renameSync(path.join(latest, TIDE), path.join(youtubeDir(app), "Serenity", TIDE));
}

/** Writes other bytes under a talk's name in Latest, so it is no longer the file the move listed. */
const changeInLatest = (app: App, name: string) =>
  fs.writeFileSync(path.join(youtubeDir(app), "Latest", name), `a newer copy of ${name}`);

const STOPPED = "Moving this playlist's folder did not finish.";
const playlistHeading = (page: Page) => page.getByRole("heading", { level: 2, name: /^Latest/ });

test("a stopped folder move names its missing file on its playlist and in Edit, and Finish move completes it once it is back", async ({
  page,
  app,
}) => {
  await stopMidMove(app);
  const waiting = path.join(youtubeDir(app), "Latest", HARBOR);
  const away = path.join(app.directories.data, "away.m4a");
  fs.renameSync(waiting, away);
  await app.start();

  await page.goto(`${app.url}/youtube?playlist=${SERENITY}`);
  const banner = page.getByRole("region", { name: STOPPED });
  await expect(banner).toContainText("Files in Serenity: 1 of 4. Still in Latest: 2.");
  await expect(banner).toContainText("Until the move ends, SubSmelt downloads nothing new for this playlist");
  await expect(banner).toContainText(`1 file is in neither Latest nor Serenity.YouTube/Latest/${HARBOR}`);
  await expect(banner.getByRole("button", { name: "Finish move" })).toBeHidden();
  await expect(banner.getByRole("button", { name: "Finish with what is there" })).toBeEnabled();
  await expect(banner.getByRole("button", { name: "Forget this move" })).toBeDisabled();
  await expect(banner).toContainText(
    `Cannot run while 1 file of the move is in the folder the playlist does not use: YouTube/Serenity/${TIDE}.`,
  );

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Latest" });
  await expect(dialog.getByRole("region", { name: STOPPED })).toContainText(
    "1 file is in neither Latest nor Serenity.",
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  fs.renameSync(away, waiting);
  await banner.getByRole("button", { name: "Check again" }).click();
  await expect(banner).toContainText("Files in Serenity: 1 of 4. Still in Latest: 3.");
  await expect(banner).toContainText("Moves the 3 files still in Latest to Serenity and ends the move.");
  await banner.getByRole("button", { name: "Finish move" }).click();
  await expect(page.getByText("The folder moved to Serenity.")).toBeVisible();
  await expect(banner).toBeHidden();
  await expect(playlistHeading(page)).toBeFocused();
  const { playlists } = await (await fetch(`${app.url}/api/youtube/playlists`)).json();
  expect([playlists[0].folder, playlists[0].folderMove]).toEqual(["Serenity", null]);
  expect(fs.readdirSync(path.join(youtubeDir(app), "Serenity")).sort()).toEqual([...TALKS].sort());
});

test("Forget this move says why when the disk changed under it, then forgets the move and focuses the playlist", async ({
  page,
  app,
}) => {
  await stopMidMove(app);
  const latest = path.join(youtubeDir(app), "Latest");
  // Every talk is back in Latest as a copy from a backup: the names the records hold, but not the files the move listed.
  fs.rmSync(path.join(youtubeDir(app), "Serenity"), { recursive: true });
  for (const name of TALKS) fs.writeFileSync(path.join(latest, name), "restored from a backup");
  await app.start();

  await page.goto(`${app.url}/youtube?playlist=${SERENITY}`);
  const banner = page.getByRole("region", { name: STOPPED });
  await expect(banner).toContainText("4 files in Latest changed since the move began.");
  await expect(banner).toContainText("Ends the move without moving any file. The playlist keeps the folder Latest.");
  await expect(banner.getByRole("button", { name: "Finish move" })).toBeHidden();
  const serenity = path.join(youtubeDir(app), "Serenity");
  fs.mkdirSync(serenity);
  fs.writeFileSync(path.join(serenity, TIDE), "another file of the same name");
  await banner.getByRole("button", { name: "Forget this move" }).click();
  const confirm = page.getByRole("dialog", { name: "Forget this move?" });
  await expect(confirm).toContainText("without moving or deleting any file");
  await expect(confirm).toContainText("The playlist keeps the folder Latest.");
  await confirm.getByRole("button", { name: "Forget this move" }).click();
  const refused = banner.getByRole("alert").filter({ hasText: "Cannot run while" });
  await expect(refused).toHaveText(
    `Cannot run while 1 file of the move is in the folder the playlist does not use: YouTube/Serenity/${TIDE}.`,
  );
  await expect(refused).toBeFocused();

  fs.rmSync(serenity, { recursive: true });
  await banner.getByRole("button", { name: "Check again" }).click();
  await expect(banner.getByRole("button", { name: "Forget this move" })).toBeEnabled();
  await banner.getByRole("button", { name: "Forget this move" }).click();
  await confirm.getByRole("button", { name: "Forget this move" }).click();

  await expect(page.getByText("The move was forgotten. No file was moved.")).toBeVisible();
  await expect(banner).toBeHidden();
  await expect(playlistHeading(page)).toBeFocused();
  const { playlists } = await (await fetch(`${app.url}/api/youtube/playlists`)).json();
  expect([playlists[0].folder, playlists[0].folderMove]).toEqual(["Latest", null]);
  expect(fs.readdirSync(latest).sort()).toEqual([...TALKS].sort());
});

test("Finish with what is there lists what it will do by name, asks again when the disk changes, and ends the move", async ({
  page,
  app,
}) => {
  await stopMidMove(app);
  changeInLatest(app, HARBOR);
  fs.renameSync(path.join(youtubeDir(app), "Latest", SHOAL), path.join(app.directories.data, SHOAL));
  await app.start();

  await page.goto(`${app.url}/youtube?playlist=${SERENITY}`);
  const banner = page.getByRole("region", { name: STOPPED });
  await expect(banner).toContainText(`1 file in Latest changed since the move began.YouTube/Latest/${HARBOR}`);
  await expect(banner).toContainText(`1 file is in neither Latest nor Serenity.YouTube/Latest/${SHOAL}`);
  await banner.getByRole("button", { name: "Finish with what is there" }).click();

  const confirm = page.getByRole("dialog", { name: "Finish with what is there?" });
  await expect(confirm).toContainText("the playlist then uses the folder Serenity");
  await expect(confirm).toContainText(`1 file moves to Serenity.YouTube/Latest/${REEF}`);
  await expect(confirm).toContainText(
    `1 file changed since the move began. It is kept as it is now, in Serenity.YouTube/Latest/${HARBOR}`,
  );
  await expect(confirm).toContainText(
    `1 file is in neither folder. Its video shows Files missing.YouTube/Latest/${SHOAL}`,
  );
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();

  fs.rmSync(path.join(youtubeDir(app), "Latest", REEF));
  await confirm.getByRole("button", { name: "Finish with what is there" }).click();
  await expect(confirm.getByRole("alert")).toContainText("The files on disk changed since this list was read.");
  await expect(confirm).toContainText("2 files are in neither folder.");
  await expect(confirm).not.toContainText("moves to Serenity");
  expect(fs.existsSync(path.join(youtubeDir(app), "Latest", HARBOR))).toBe(true);

  await confirm.getByRole("button", { name: "Finish with what is there" }).click();
  await expect(confirm).toBeHidden();
  await expect(
    page.getByText("The move ended with the files that were there. The playlist uses the folder Serenity."),
  ).toBeVisible();
  await expect(banner).toBeHidden();
  await expect(playlistHeading(page)).toBeFocused();
  const { playlists } = await (await fetch(`${app.url}/api/youtube/playlists`)).json();
  expect([playlists[0].folder, playlists[0].folderMove]).toEqual(["Serenity", null]);
  expect(fs.readdirSync(path.join(youtubeDir(app), "Serenity")).sort()).toEqual([HARBOR, TIDE].sort());
  expect(fs.readFileSync(path.join(youtubeDir(app), "Serenity", HARBOR), "utf8")).toBe(`a newer copy of ${HARBOR}`);
});

test("a stopped move whose folder cannot be read names the folder, counts no file, and finishes once it can be read", async ({
  page,
  app,
}) => {
  test.skip(process.getuid?.() === 0, "no permission stops root from reading a folder");
  await stopMidMove(app);
  const serenity = path.join(youtubeDir(app), "Serenity");
  fs.chmodSync(serenity, 0o000);
  try {
    await app.start();
    await page.goto(`${app.url}/youtube?playlist=${SERENITY}`);
    const banner = page.getByRole("region", { name: STOPPED });
    await expect(banner).toContainText(
      "YouTube/Serenity cannot be read, so SubSmelt does not know what is in it. Check its permissions and that its volume is mounted. The system's message: EACCES",
    );
    await expect(banner).not.toContainText("Files in Serenity");
    await expect(banner).not.toContainText("in neither");
    await expect(banner.getByRole("button", { name: "Finish move" })).toBeHidden();
    await expect(banner.getByRole("button", { name: "Finish with what is there" })).toBeHidden();
    await expect(banner.getByRole("button", { name: "Forget this move" })).toBeDisabled();
    await expect(banner).toContainText("Cannot run while a folder of the move cannot be read.");
    // Set by a run that keeps pictures of the banner; the folder is outside the repository.
    const shots = process.env.FOLDER_MOVE_SHOTS;
    for (const width of shots ? [375, 1280] : []) {
      await page.setViewportSize({ width, height: 900 });
      await banner.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(shots!, `banner-unreadable-${width}.png`), fullPage: true });
    }

    fs.chmodSync(serenity, 0o755);
    await banner.getByRole("button", { name: "Check again" }).click();
    await expect(banner).toContainText("Files in Serenity: 1 of 4. Still in Latest: 3.");
    for (const width of shots ? [375, 1280] : []) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({ path: path.join(shots!, `banner-stopped-${width}.png`), fullPage: true });
    }
    await banner.getByRole("button", { name: "Finish move" }).click();
    await expect(page.getByText("The folder moved to Serenity.")).toBeVisible();
    expect(fs.readdirSync(serenity).sort()).toEqual([...TALKS].sort());
  } finally {
    fs.chmodSync(serenity, 0o755);
  }
});

test("a folder move cut short by a stop is finished when SubSmelt starts again", async ({ page, app }) => {
  await stopMidMove(app);
  await app.start();

  const { playlists } = await (await fetch(`${app.url}/api/youtube/playlists`)).json();
  expect([playlists[0].folder, playlists[0].folderMove]).toEqual(["Serenity", null]);
  await page.goto(`${app.url}/youtube?playlist=${SERENITY}`);
  await expect(page.getByText(/YouTube\/Serenity/).first()).toBeVisible();
  expect(fs.readdirSync(path.join(youtubeDir(app), "Serenity")).sort()).toEqual([...TALKS].sort());
  expect(fs.existsSync(path.join(youtubeDir(app), "Latest"))).toBe(false);
});

test("the folder move works from the keyboard: focus follows each step and never leaves the dialog", async ({
  page,
  app,
}) => {
  app.youtubeListing(listing(SERENITY, "Serenity"));
  await post(`${app.url}/api/youtube/playlists`, { url: SERENITY, title: "Latest", folder: "Latest", mode: "manual" });
  const youtube = path.join(app.directories.media, "YouTube");
  fs.mkdirSync(path.join(youtube, "Latest"), { recursive: true });
  fs.writeFileSync(path.join(youtube, "Latest", "Tide talk [serenity001].m4a"), "media");
  fs.mkdirSync(path.join(youtube, "Taken"));
  fs.writeFileSync(path.join(youtube, "Taken", "kept.txt"), "kept");

  await page.goto(`${app.url}/youtube?playlist=${SERENITY}`);
  await page.getByRole("button", { name: "Edit", exact: true }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Edit Latest" });
  const folder = dialog.getByLabel("Folder");
  const save = dialog.getByRole("button", { name: "Save", exact: true });
  const tabTo = async (target: typeof folder) => {
    const focused = () => target.evaluate((node) => node === document.activeElement);
    for (let presses = 0; presses < 40 && !(await focused()); presses++) await page.keyboard.press("Tab");
    await expect(target).toBeFocused();
  };
  await tabTo(folder);

  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("Taken");
  await tabTo(save);
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("YouTube/Taken already exists and holds files");
  await expect(folder).toBeFocused();

  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("Serenity");
  await page.keyboard.press("Enter");
  const moveButton = dialog.getByRole("button", { name: "Move folder and save" });
  await expect(moveButton).toBeFocused();
  const focusInDialog = () => page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
  for (const key of ["Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    expect(await focusInDialog(), `focus after ${key}`).toBe(true);
  }
  await expect(moveButton).toBeFocused();

  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "Back" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(folder).toBeFocused();
  await expect(folder).toHaveValue("Serenity");

  await page.keyboard.press("Enter");
  await expect(moveButton).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(fs.existsSync(path.join(youtube, "Latest", "Tide talk [serenity001].m4a"))).toBe(true);
});
