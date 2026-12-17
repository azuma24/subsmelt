import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import { emptyFolderSettings } from "../../shared/folder-settings.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-folder-settings-"));
const media = path.join(root, "media");
const configDir = path.join(root, "config");
fs.mkdirSync(media);
fs.mkdirSync(configDir);
process.env.MEDIA_DIR = media;
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = configDir;
fs.writeFileSync(
  path.join(configDir, "config.json"),
  JSON.stringify({
    settings: {
      directory_rules: JSON.stringify([
        { id: "a", path: "Serenity/Extras", enabled: true, translateWithoutVideo: "on", taskIds: [] },
      ]),
      subtitle_intake_rules: JSON.stringify([
        { path: "Anchor", language: "en", fallback: "off", otherLanguages: true },
      ]),
    },
  }),
);

const config = await import("../config.js");
const db = await import("../db.js");
const { registerFolderSettingsRoutes } = await import("./folder-settings.js");
const { getScanHold } = await import("../scan-hold.js");
const { scanAndEnqueue } = await import("../library-scan.js");
const { decidedTopFolders } = await import("../folder-settings.js");
const { requestStop } = await import("../queue.js");
const { transcriptionWork } = await import("../transcription/work.js");
transcriptionWork.start = () => {};

const app = express();
app.use(express.json());
registerFolderSettingsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(async () => {
  await scanAndEnqueue("poll").catch(() => {});
  await delay(300);
  requestStop();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  fs.rmSync(root, { recursive: true, force: true });
});

const send = async (method: string, route: string, body?: unknown) => {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};
const settingsOf = async (folder: string) =>
  (await send("GET", "/folder-settings")).body.folders.find((entry: { path: string }) => entry.path === folder);
const inherit = {
  automation: "inherit",
  source: { kind: "inherit" },
  noSubtitle: "inherit",
  extraTaskIds: [],
  withoutVideo: "inherit",
};
const jobCount = (folder: string) =>
  db.listJobTaskStatuses().filter((job) => job.srt_path.startsWith(path.join(media, folder) + path.sep)).length;

function addMovies(folder: string, names: string[]) {
  fs.mkdirSync(path.join(media, folder), { recursive: true });
  for (const name of names) {
    fs.writeFileSync(path.join(media, folder, `${name}.mkv`), "video");
    fs.writeFileSync(path.join(media, folder, `${name}.srt`), "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
  }
}

config.setSettings({ scan_hold_limit: "2", transcription_enabled: "0" });

test("saved directory and subtitle source rules move into folder settings at start", async () => {
  assert.equal(config.getSetting("directory_rules"), "");
  assert.equal(config.getSetting("subtitle_intake_rules"), "");
  assert.deepEqual(await settingsOf("Serenity/Extras"), {
    ...emptyFolderSettings("Serenity/Extras"),
    withoutVideo: "on",
    newOnlySince: null,
    baselineVideos: 0,
  });
  assert.deepEqual((await settingsOf("Anchor")).source, { kind: "language", language: "en", otherLanguages: true });
  assert.equal((await settingsOf("Anchor")).noSubtitle, "ask");
});

test("the drawer saves automation and subtitle settings in one request, and removes them", async () => {
  addMovies("Drawer", ["One", "Two"]);
  const extra = config.createTask({
    source_lang: config.AUTO_SOURCE_LANGUAGE,
    target_lang: "Japanese",
    output_pattern: "{{name}}.ja.srt",
    lang_code: "ja",
    enabled: 0,
  }).lastInsertRowid;

  const saved = await send("PUT", "/folder-settings", {
    path: "Drawer",
    automation: "new_only",
    source: { kind: "language", language: "en", otherLanguages: true },
    noSubtitle: "ask",
    extraTaskIds: [extra],
    withoutVideo: "off",
  });

  assert.equal(saved.status, 200);
  const entry = await settingsOf("Drawer");
  assert.equal(entry.automation, "new_only");
  assert.equal(entry.baselineVideos, 2);
  assert.match(entry.newOnlySince, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(entry.source, { kind: "language", language: "en", otherLanguages: true });
  assert.deepEqual([entry.noSubtitle, entry.extraTaskIds, entry.withoutVideo], ["ask", [extra], "off"]);

  assert.equal((await send("DELETE", "/folder-settings?path=Drawer")).status, 200);
  assert.equal(await settingsOf("Drawer"), undefined);
});

test("a save without the translation extras, as an older page sends it, inherits them", async () => {
  const extras = async () => {
    const record = await settingsOf("Anchor/Talks");
    return [record.transcriptCleanup, record.qualityChecks, record.reviewPass];
  };
  assert.equal(
    (await send("PUT", "/folder-settings", { ...inherit, path: "Anchor/Talks", automation: "manual" })).status,
    200,
  );
  assert.deepEqual(await extras(), ["inherit", "inherit", "inherit"]);

  const fix = { ...inherit, path: "Anchor/Talks", qualityChecks: "off", reviewPass: "fix" };
  assert.equal((await send("PUT", "/folder-settings", fix)).status, 200);
  assert.deepEqual(await extras(), ["inherit", "off", "fix"]);
  assert.equal((await send("PUT", "/folder-settings", { ...fix, reviewPass: "always" })).status, 400);
  assert.deepEqual(await extras(), ["inherit", "off", "fix"]);

  await send("DELETE", "/folder-settings?path=Anchor%2FTalks");
});

test("a save for an unsafe folder is refused, and one naming a missing task saves without it", async () => {
  assert.equal(
    (await send("PUT", "/folder-settings", { ...inherit, path: "../etc", automation: "manual" })).status,
    400,
  );
  assert.equal(
    (await send("PUT", "/folder-settings", { ...inherit, path: "Drawer", extraTaskIds: [9999], automation: "manual" }))
      .status,
    200,
  );
  assert.deepEqual((await settingsOf("Drawer")).extraTaskIds, []);
  await send("DELETE", "/folder-settings?path=Drawer");
  await scanAndEnqueue("poll");
});

test("each choice for a new folder writes its settings and decides the folder", async () => {
  for (const folder of ["Choose new", "Choose manual", "Choose global", "Choose later"]) {
    addMovies(folder, ["A", "B", "C"]);
  }
  await scanAndEnqueue("poll");
  assert.deepEqual(
    getScanHold()
      .folders.filter((held) => held.reason === "new_folder")
      .map((held) => held.folder)
      .sort(),
    ["Choose global", "Choose later", "Choose manual", "Choose new"],
  );

  await send("PUT", "/folder-settings", { ...inherit, path: "Choose new", automation: "new_only" });
  await send("PUT", "/folder-settings", { ...inherit, path: "Choose manual", automation: "manual" });
  await send("POST", "/scan/hold/start", { folders: ["Choose global"] });
  const later = await send("POST", "/scan/hold/dismiss", { folders: ["Choose later"] });

  assert.equal((await settingsOf("Choose new")).baselineVideos, 3);
  assert.equal((await settingsOf("Choose manual")).automation, "manual");
  assert.equal(await settingsOf("Choose global"), undefined);
  assert.equal(jobCount("Choose global"), 3);
  assert.equal(later.body.folders.find((held: { folder: string }) => held.folder === "Choose later").notice, "hidden");
  const decided = decidedTopFolders();
  assert.deepEqual(
    ["Choose new", "Choose manual", "Choose global", "Choose later"].map((folder) => decided.has(folder)),
    [true, true, true, false],
  );

  await scanAndEnqueue("poll");
  assert.equal(jobCount("Choose new") + jobCount("Choose manual"), 0, "their backlog stays manual");
});

test("new files only refuses a folder that leads out of the media folder, and a missing one, without its path", async () => {
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "Private.mkv"), "video");
  fs.symlinkSync(outside, path.join(media, "Escape"));

  const escaped = await send("PUT", "/folder-settings", { ...inherit, path: "Escape", automation: "new_only" });
  const missing = await send("PUT", "/folder-settings", { ...inherit, path: "Nowhere", automation: "new_only" });

  assert.deepEqual([escaped.status, missing.status], [400, 404]);
  for (const { body } of [escaped, missing]) {
    assert.ok(!body.error.includes(root) && !body.error.includes(fs.realpathSync(root)), body.error);
  }
  assert.equal(await settingsOf("Escape"), undefined);
  assert.equal(await settingsOf("Nowhere"), undefined);
});
