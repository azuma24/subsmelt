import fs from "node:fs";
import path from "node:path";
import { makePictureVideo, makeVideo } from "../../src/server/embedded/video.fixtures";
import { test, expect, type AppFixture } from "./fixtures";

const english = ["I never told you.", "We were by the river.", "Then the lights went out."];
const french = ["Je ne te l'ai jamais dit.", "Nous étions près de la rivière.", "Puis tout s'est éteint."];

function addVideos(app: AppFixture): string {
  const folder = path.join(app.directories.media, "Serenity");
  fs.mkdirSync(folder);
  makeVideo(path.join(folder, "Serenity 01.mkv"), [
    { lines: english, language: "eng", flags: "default" },
    { lines: french, language: "fre", title: "Français" },
    { lines: english.slice(0, 1), language: "eng", title: "Signs & Songs" },
  ]);
  makeVideo(path.join(folder, "Serenity 02.mkv"), [{ lines: english, language: "eng" }]);
  makePictureVideo(path.join(folder, "Anchor.mkv"));
  return folder;
}

const files = (folder: string) => fs.readdirSync(folder).sort();

test("a video's tracks are previewed, extracted and marked, and image tracks say why not", async ({ page, app }) => {
  const folder = addVideos(app);
  await page.goto(`${app.url}/?status=all`);
  await page
    .getByRole("button", { name: /Serenity 01/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Subtitles inside the video" }).click();
  const tracks = page.getByRole("list", { name: "Subtitles inside the video" }).getByRole("listitem");
  await expect(tracks.first()).toContainText("English · Full · Default · SRT");

  await tracks.first().getByRole("button", { name: "Preview" }).click();
  await expect(tracks.first().getByText("We were by the river.")).toBeVisible();
  expect(files(folder)).toEqual(["Anchor.mkv", "Serenity 01.mkv", "Serenity 02.mkv"]);

  await tracks.filter({ hasText: "French" }).getByRole("checkbox").check();
  await page.getByRole("button", { name: "Extract 1 track" }).click();
  await expect(page.getByText(/^Extracted as Serenity 01\.f.*\.srt$/)).toBeVisible();
  expect(files(folder)).toHaveLength(4);

  await page
    .getByRole("button", { name: /Anchor/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Subtitles inside the video" }).click();
  await expect(page.getByText("Image-based subtitle — OCR required, extraction skipped.")).toBeVisible();
});

test("a folder's subtitles are extracted after a preview that writes nothing", async ({ page, app }) => {
  const folder = addVideos(app);
  const before = files(folder);
  await page.goto(`${app.url}/?status=all&folder=Serenity`);
  await page.getByRole("button", { name: "Extract subtitles…" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Extract subtitles from videos" });
  await dialog.getByRole("radio", { name: /Every text track/ }).check();
  await expect(dialog.getByText("4 subtitle files will be saved beside their videos.")).toBeVisible();
  await expect(dialog.getByText("Image subtitles only (OCR required)")).toBeVisible();
  expect(files(folder)).toEqual(before);

  await dialog.getByRole("button", { name: "Extract 4 subtitles" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Extracting 4 subtitles")).toBeVisible();
  await expect.poll(() => files(folder).length).toBe(before.length + 4);
});
