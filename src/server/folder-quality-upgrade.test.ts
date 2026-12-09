import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import Database from "better-sqlite3";

// A 1.0.1 folder_settings table, before a folder could set its translation extras.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-folder-quality-upgrade-"));
const media = path.join(root, "media");
fs.mkdirSync(path.join(media, "Movies"), { recursive: true });
fs.mkdirSync(path.join(root, "data"));
process.env.MEDIA_DIR = media;
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
const before = new Database(path.join(root, "data", "subsmelt.db"));
before.exec(`
  CREATE TABLE folder_settings (
    path TEXT PRIMARY KEY,
    automation TEXT NOT NULL CHECK (automation IN ('inherit', 'new_only', 'manual')),
    new_only_since TEXT,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('inherit', 'any', 'language')),
    source_language TEXT,
    other_languages INTEGER NOT NULL DEFAULT 0,
    no_subtitle TEXT NOT NULL CHECK (no_subtitle IN ('inherit', 'ask', 'transcribe', 'transcribe_and_translate')),
    without_video TEXT NOT NULL CHECK (without_video IN ('inherit', 'on', 'off')),
    CHECK ((automation = 'new_only') = (new_only_since IS NOT NULL)),
    CHECK ((source_kind = 'language') = (source_language IS NOT NULL))
  );
  INSERT INTO folder_settings (path, automation, source_kind, no_subtitle, without_video)
    VALUES ('Movies', 'manual', 'inherit', 'inherit', 'on');
`);
before.close();

const config = await import("./config.js");
const { folderPolicy, listFolderSettings, saveFolderSettings } = await import("./folder-settings.js");
after(() => fs.rmSync(root, { recursive: true, force: true }));

test("a folder saved before it could set the translation extras keeps its settings and follows the global ones", () => {
  config.setSettings({ transcript_cleanup: "1", quality_checks: "0", review_pass: "fix" });

  const [movies] = listFolderSettings();
  assert.equal(movies.path, "Movies");
  assert.equal(movies.automation, "manual");
  assert.equal(movies.withoutVideo, "on");
  assert.deepEqual(
    [movies.transcriptCleanup, movies.qualityChecks, movies.reviewPass],
    ["inherit", "inherit", "inherit"],
  );
  assert.deepEqual(folderPolicy(media).qualityOptions(path.join(media, "Movies", "Serenity.srt")), {
    transcriptCleanup: true,
    qualityChecks: false,
    reviewPass: "fix",
  });
});

test("that folder can then set its own", async () => {
  const [movies] = listFolderSettings();
  await saveFolderSettings({ ...movies, reviewPass: "off", qualityChecks: "on" }, media);

  assert.deepEqual(folderPolicy(media).qualityOptions(path.join(media, "Movies", "Serenity.srt")), {
    transcriptCleanup: true,
    qualityChecks: true,
    reviewPass: "off",
  });
});
