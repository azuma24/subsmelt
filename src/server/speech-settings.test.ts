import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { namedSpeechSettings } from "./speech-settings.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "speech-connections-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.CONFIG_DIR = path.join(root, "config");
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");

fs.mkdirSync(process.env.CONFIG_DIR);
const file = path.join(process.env.CONFIG_DIR, "config.json");
const original = {
  transcription_provider: "scribecrate",
  transcription_backend_url: "https://scribe.test",
  transcription_backend_token: "private-key",
};
fs.writeFileSync(file, JSON.stringify({ settings: original }));
const { getAllSettings, setSettings } = await import("./config.js");

test("a single saved connection stays with its original effective provider after migration", () => {
  const settings = getAllSettings();
  assert.equal(settings.transcription_provider, "scribecrate");
  assert.equal(settings.scribecrate_backend_url, original.transcription_backend_url);
  assert.equal(settings.scribecrate_backend_token, original.transcription_backend_token);
  assert.equal(settings.whisper_backend_url, "");
  assert.equal(settings.whisper_backend_token, "");
  setSettings({ whisper_backend_url: "http://whisper.test", whisper_backend_token: "other-key" });
  const raw = fs.readFileSync(file, "utf8");
  assert.equal(raw.split("private-key").length, 2);
  assert.equal(raw.split("other-key").length, 2);
  const saved = JSON.parse(raw).settings;
  assert.equal(saved.transcription_provider, original.transcription_provider);
  const reopened = namedSpeechSettings(saved, saved.transcription_provider);
  assert.equal(reopened.whisper_backend_token, "other-key");
  assert.equal(reopened.scribecrate_backend_token, original.transcription_backend_token);
  assert.equal(getAllSettings().transcription_backend_token, original.transcription_backend_token);
});
