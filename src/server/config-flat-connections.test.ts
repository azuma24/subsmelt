import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A config from before saved connections: only the single-connection keys.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-flat-connections-"));
const configDir = path.join(root, "config");
const configFile = path.join(configDir, "config.json");
fs.mkdirSync(configDir);
fs.writeFileSync(
  configFile,
  JSON.stringify({
    settings: {
      llm_endpoint: "http://10.0.0.9:1234/v1",
      model: "local-model",
      api_key: "sk-local",
      cloud_api_key_openai: "sk-openai",
      cloud_model_openai: "gpt-4o",
      cloud_provider: "openai",
    },
  }),
);
process.env.CONFIG_DIR = configDir;
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");
const config = await import("./config.js");
after(() => fs.rmSync(root, { recursive: true, force: true }));

const brief = (raw: string) =>
  JSON.parse(raw).map(({ id, provider, endpoint, model, apiKey }: Record<string, string>) => ({
    id,
    provider,
    endpoint,
    model,
    apiKey,
  }));

test("a config with only the single-connection LLM keys becomes saved connections at load", () => {
  assert.deepEqual(brief(config.getSetting("llm_connections")), [
    { id: "local", provider: "local", endpoint: "http://10.0.0.9:1234/v1", model: "local-model", apiKey: "sk-local" },
    { id: "openai", provider: "openai", endpoint: "", model: "gpt-4o", apiKey: "sk-openai" },
  ]);
});

test("the cloud provider the old config selected stays the active connection", () => {
  assert.equal(config.getSetting("active_connection_id"), "openai");
});

test("the next save keeps the migrated connections and drops the single-connection keys", () => {
  config.setSettings({ auto_scan_interval: "45" });
  const saved = JSON.parse(fs.readFileSync(configFile, "utf8")).settings;
  assert.equal(saved.llm_endpoint, undefined);
  assert.equal(saved.api_key, undefined);
  assert.equal(brief(saved.llm_connections)[0].apiKey, "sk-local");
});
