import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-folder-settings-upgrade-"));
const configDir = path.join(root, "config");
fs.mkdirSync(path.join(root, "media", "downloads", "subtitles"), { recursive: true });
fs.mkdirSync(configDir);
process.env.MEDIA_DIR = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = configDir;

const directoryRules = JSON.stringify([
  {
    id: "1781424427845-459p0d8c0zb",
    path: "downloads/subtitles",
    enabled: true,
    translateWithoutVideo: "on",
    taskIds: [1],
  },
  { id: "1781424521081-g3jj761h9ri", path: "downloads", enabled: true, translateWithoutVideo: "inherit", taskIds: [1] },
]);
const intakeRules = JSON.stringify([{ path: "Anchor", language: "en", fallback: "off" }]);
const task = (id: number, target: string, code: string) => ({
  id,
  source_lang: "Automatic",
  target_lang: target,
  output_pattern: "{{name}}.{{lang_code}}.srt",
  lang_code: code,
  enabled: 1,
  prompt_override: "",
  created_at: "2026-10-04T02:27:27.743Z",
});
fs.writeFileSync(
  path.join(configDir, "config.json"),
  JSON.stringify({
    settings: { directory_rules: directoryRules, subtitle_intake_rules: intakeRules },
    tasks: [task(2, "English", "eng"), task(5, "Traditional Chinese (Taiwan)", "chi")],
    _next_task_id: 6,
  }),
);

const config = await import("../config.js");
const { migrateLegacyFolderRules } = await import("../folder-settings.js");
const { registerFolderSettingsRoutes } = await import("./folder-settings.js");
const { registerSettingsTasksRoutes } = await import("./settings-tasks.js");
const { scanAndEnqueue } = await import("../library-scan.js");

const app = express();
app.use(express.json());
registerFolderSettingsRoutes(app);
registerSettingsTasksRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(async () => {
  // A settings save starts a scan in the background; it must end before its folders go.
  await scanAndEnqueue("poll").catch(() => {});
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
const backupFile = path.join(configDir, "config.json.pre-folder-settings.bak");

test("rules that name a deleted task move over without it", async () => {
  assert.deepEqual((await settingsOf("downloads/subtitles")).extraTaskIds, []);
  assert.equal((await settingsOf("downloads/subtitles")).withoutVideo, "on");
  assert.equal(await settingsOf("downloads"), undefined, "a rule left with nothing to set is not kept");
});

test("a save that still names a deleted task keeps the tasks that exist", async () => {
  const saved = await send("PUT", "/folder-settings", {
    ...inherit,
    path: "downloads/subtitles",
    withoutVideo: "on",
    extraTaskIds: [1, 5],
  });

  assert.equal(saved.status, 200);
  assert.deepEqual((await settingsOf("downloads/subtitles")).extraTaskIds, [5]);
});

test("deleting a task takes it out of every folder's extra languages", async () => {
  await send("PUT", "/folder-settings", { ...inherit, path: "downloads", extraTaskIds: [2, 5] });

  assert.equal((await send("DELETE", "/tasks/5")).status, 200);

  assert.deepEqual((await settingsOf("downloads")).extraTaskIds, [2]);
  assert.deepEqual((await settingsOf("downloads/subtitles")).extraTaskIds, []);
});

test("the old rules are kept in a backup next to config.json, written once", () => {
  const original = { directory_rules: directoryRules, subtitle_intake_rules: intakeRules };
  assert.deepEqual(JSON.parse(fs.readFileSync(backupFile, "utf8")), original);
  assert.equal(config.getSetting("directory_rules"), "");

  config.setSettings({ directory_rules: JSON.stringify([{ id: "x", path: "Anchor", enabled: true, taskIds: [2] }]) });
  migrateLegacyFolderRules();
  migrateLegacyFolderRules();

  assert.deepEqual(JSON.parse(fs.readFileSync(backupFile, "utf8")), original);
  assert.equal(config.getSetting("directory_rules"), "");
});
