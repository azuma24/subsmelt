import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-settings-schema-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
const config = await import("./config.js");
const { readSettings, settingError, SETTINGS } = await import("./settings-schema.js");

test("the schema names exactly the settings the server stores", () => {
  const stored = Object.keys(config.getAllSettings()).sort();
  assert.deepEqual(Object.keys(SETTINGS).sort(), stored);
});

test("a save is checked by kind: flags, enums, numbers in range, JSON documents", () => {
  assert.equal(settingError("refine_pass", "1"), null);
  assert.equal(settingError("refine_pass", "yes"), "refine_pass must be 1 or 0");
  assert.equal(settingError("llm_mode", "parallel"), null);
  assert.equal(settingError("llm_mode", "round_robin"), "llm_mode must be one of single, fallback, parallel");
  assert.equal(settingError("context_window", "20"), null);
  assert.equal(settingError("context_window", "101"), "context_window must be a whole number from 0 to 100");
  assert.equal(settingError("context_window", "1e2"), "context_window must be a whole number from 0 to 100");
  assert.equal(settingError("scan_profiles", "[]"), null);
  assert.equal(settingError("scan_profiles", "[oops"), "scan_profiles must be valid JSON");
  assert.equal(settingError("prompt", "anything goes"), null);
  assert.equal(settingError("not_a_setting", "x"), null);
});

test("readSettings returns typed values and falls back to the default for a bad stored value", () => {
  config.setSettings({ context_window: "25", refine_pass: "1", llm_mode: "fallback" });
  let typed = readSettings();
  assert.equal(typed.context_window, 25);
  assert.equal(typed.refine_pass, true);
  assert.equal(typed.llm_mode, "fallback");
  assert.equal(typeof typed.prompt, "string");

  config.setSettings({ context_window: "lots", llm_mode: "sideways", parallel_chunks: "99" });
  typed = readSettings();
  assert.equal(typed.context_window, 5, "unparseable number falls back to the default");
  assert.equal(typed.llm_mode, "single", "unknown enum value falls back to the default");
  assert.equal(typed.parallel_chunks, 1, "out-of-range number falls back to the default");
});
