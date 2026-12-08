import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-config-backups-"));
const configDir = path.join(root, "config");
fs.mkdirSync(configDir);
fs.writeFileSync(
  path.join(configDir, "config.json"),
  JSON.stringify({ settings: { scan_folders: "start", transcription_backend_token: "whisper-token" } }),
);
process.env.CONFIG_DIR = configDir;
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");
const { CONFIG_BACKUP_COUNT, getSetting, setSetting } = await import("./config.js");

const backupDir = path.join(configDir, "config-backups");
const backups = () => fs.readdirSync(backupDir).sort();
const savedFolders = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(backupDir, name), "utf8")).settings.scan_folders as string;

test("each save keeps the config.json it replaces, newest last, and only the last few", () => {
  for (let i = 1; i <= CONFIG_BACKUP_COUNT + 3; i++) setSetting("scan_folders", `edit-${i}`);

  const kept = backups();
  assert.equal(kept.length, CONFIG_BACKUP_COUNT);
  assert.deepEqual(
    kept.map(savedFolders),
    Array.from({ length: CONFIG_BACKUP_COUNT }, (_, i) => `edit-${i + 3}`),
  );
  assert.equal(getSetting("scan_folders"), `edit-${CONFIG_BACKUP_COUNT + 3}`);
  for (const name of kept) assert.match(name, /^config-\d{8}T\d{9}Z\.json$/);
});

test("backups are as private as config.json and a save that changes nothing adds none", () => {
  const before = backups();
  setSetting("scan_folders", getSetting("scan_folders"));
  assert.deepEqual(backups(), before);

  assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700);
  for (const name of before) assert.equal(fs.statSync(path.join(backupDir, name)).mode & 0o777, 0o600);
});
