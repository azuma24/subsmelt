import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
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
  await expect(dialog.getByLabel("Folder")).toHaveValue("Anchor");

  await dialog.getByLabel("Folder").fill("latest");
  await expect(dialog.getByRole("alert")).toContainText("Latest already saves into this folder");
  await expect(dialog.getByRole("button", { name: "Follow playlist", exact: true })).toBeDisabled();
});

type App = { directories: { media: string; data: string } };
const TALKS = ["Tide talk [serenity001].m4a", "Harbor talk [serenity002].m4a"];
const youtubeDir = (app: App) => path.join(app.directories.media, "YouTube");

/** Writes the record a move of Latest to Serenity leaves when its process dies, listing the talks as they are in Latest now. */
function recordStoppedMove(app: App) {
  const files = TALKS.map((name) => {
    const { size, mtimeMs } = fs.statSync(path.join(youtubeDir(app), "Latest", name));
    return [name, size, Math.round(mtimeMs)];
  });
  const move = {
    version: 3,
    playlistId: SERENITY,
    mode: "whole",
    folder: { from: "Latest", to: "Serenity" },
    media: { from: "YouTube/Latest", to: "YouTube/Serenity" },
    notes: null,
    split: { media: false, notes: false },
    videoIds: [],
    files: { media: files, notes: [], originals: [] },
  };
  const database = new Database(path.join(app.directories.data, "subsmelt.db"));
  try {
    database
      .prepare(
        `INSERT INTO youtube_folder_moves (id, playlist_id, source, target, move, phase, started_at)
         VALUES (1, ?, 'Latest', 'Serenity', ?, 'moving', ?)`,
      )
      .run(SERENITY, JSON.stringify(move), new Date().toISOString());
  } finally {
    database.close();
  }
}

/** Follows Latest with two talks on disk, stops the app and records a move that renamed the first talk only. */
async function stopMidMove(app: App & { url: string; stop(): Promise<void>; youtubeListing(listing: unknown): void }) {
  app.youtubeListing(listing(SERENITY, "Serenity"));
  await post(`${app.url}/api/youtube/playlists`, { url: SERENITY, title: "Latest", folder: "Latest", mode: "manual" });
  const latest = path.join(youtubeDir(app), "Latest");
  fs.mkdirSync(latest, { recursive: true });
  for (const name of TALKS) fs.writeFileSync(path.join(latest, name), `media of ${name}`);
  await app.stop();
  recordStoppedMove(app);
  fs.mkdirSync(path.join(youtubeDir(app), "Serenity"));
  fs.renameSync(path.join(latest, TALKS[0]!), path.join(youtubeDir(app), "Serenity", TALKS[0]!));
}

const STOPPED = "Moving this playlist's folder did not finish.";

test("a stopped folder move counts its missing files on its playlist and in Edit, and Finish move completes it once they are back", async ({
  page,
  app,
}) => {
  await stopMidMove(app);
  const waiting = path.join(youtubeDir(app), "Latest", TALKS[1]!);
  const away = path.join(app.directories.data, "away.m4a");
  fs.renameSync(waiting, away);
  await app.start();

  await page.goto(`${app.url}/youtube?playlist=${SERENITY}`);
  const banner = page.getByRole("alert").filter({ hasText: STOPPED });
  await expect(banner).toContainText("Files in Serenity: 1 of 2. Still in Latest: 0.");
  await expect(banner).toContainText("In neither folder: 1.");
  await expect(banner).toContainText("They were expected in YouTube/Latest or YouTube/Serenity.");
  await expect(banner).toContainText("New downloads of this playlist wait until the move finishes.");
  await expect(banner).toContainText("Files the records name that are not in YouTube/Latest: 2.");
  await expect(banner).toContainText(`Details: YouTube/Latest/${TALKS[1]}: is missing from both folders`);
  await expect(banner.getByRole("button", { name: "Finish move" })).toBeHidden();
  await expect(banner.getByRole("button", { name: "Forget this move" })).toBeHidden();

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Latest" });
  await expect(dialog.getByText(STOPPED)).toBeVisible();
  await expect(dialog.getByText("In neither folder: 1.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  fs.renameSync(away, waiting);
  await banner.getByRole("button", { name: "Check again" }).click();
  await expect(banner).toContainText("Files in Serenity: 1 of 2. Still in Latest: 1.");
  await banner.getByRole("button", { name: "Finish move" }).click();
  await expect(page.getByText("The folder moved to Serenity.")).toBeVisible();
  await expect(banner).toBeHidden();
  const { playlists } = await (await fetch(`${app.url}/api/youtube/playlists`)).json();
  expect([playlists[0].folder, playlists[0].folderMove]).toEqual(["Serenity", null]);
  expect(fs.readdirSync(path.join(youtubeDir(app), "Serenity")).sort()).toEqual([...TALKS].sort());
});

test("a move the disk cannot prove is forgotten from its banner once every file is where the records say", async ({
  page,
  app,
}) => {
  await stopMidMove(app);
  const latest = path.join(youtubeDir(app), "Latest");
  // Both talks are back in Latest as copies from a backup: the names the records hold, but not the files the move listed.
  fs.rmSync(path.join(youtubeDir(app), "Serenity"), { recursive: true });
  for (const name of TALKS) fs.writeFileSync(path.join(latest, name), "restored from a backup");
  await app.start();

  await page.goto(`${app.url}/youtube?playlist=${SERENITY}`);
  const banner = page.getByRole("alert").filter({ hasText: STOPPED });
  await expect(banner).toContainText("Changed since the move began, so not provably the same files: 2.");
  await expect(banner).toContainText("Forgetting the move leaves the files and the records as they are.");
  await expect(banner.getByRole("button", { name: "Finish move" })).toBeHidden();
  await banner.getByRole("button", { name: "Forget this move" }).click();
  const confirm = page.getByRole("dialog", { name: "Forget this move?" });
  await expect(confirm).toContainText("on disk where the records say: 2. That is all of them.");
  await expect(confirm).toContainText("The playlist keeps the folder Latest.");
  await confirm.getByRole("button", { name: "Forget this move" }).click();

  await expect(page.getByText("The move was forgotten. No file was moved.")).toBeVisible();
  await expect(banner).toBeHidden();
  const { playlists } = await (await fetch(`${app.url}/api/youtube/playlists`)).json();
  expect([playlists[0].folder, playlists[0].folderMove]).toEqual(["Latest", null]);
  expect(fs.readdirSync(latest).sort()).toEqual([...TALKS].sort());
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
