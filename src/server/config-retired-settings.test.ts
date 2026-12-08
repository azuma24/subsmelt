import { after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";

// Settings an older SubSmelt saved that this version no longer has.
const RETIRED: Record<string, string> = {
  llm_endpoint: "http://10.0.0.9:1234/v1",
  api_key: "sk-retired-local",
  model: "retired-model",
  api_type: "openai",
  cloud_provider: "local",
  cloud_api_key_openai: "sk-retired-openai",
  cloud_api_key_anthropic: "",
  cloud_api_key_gemini: "",
  cloud_model_openai: "gpt-4o",
  cloud_model_anthropic: "claude-3-5-sonnet-20241022",
  cloud_model_gemini: "gemini-2.5-flash",
  dashboard_sort_by: "date",
  dashboard_sort_dir: "desc",
  transcription_path_map_from: "",
  transcription_path_map_to: "",
  transcription_transport: "upload",
  notify_webhook_url: "https://example.test/hooks/fixture",
  notify_events: "job:error,queue:finished",
  notify_format: "json",
  processing_profiles: "[]",
  transcription_folder_defaults: "[]",
  transcription_advanced_stt: "{}",
  youtube_api_key: "fixture-youtube-key",
  watch_enabled: "0",
  temperature: "0.3",
  chunk_size: "20",
  analysis_max_lines: "500",
  disable_tool_calls: "1",
  additional_context: "",
  auto_translate: "1",
  video_extensions: ".mkv,.mp4,.avi,.m4v,.ts,.wmv,.mov",
  subtitle_extensions: ".srt,.ass,.ssa,.vtt",
  scan_mode: "selected",
  scan_folders: '["Movies","Shows"]',
  show_subtitle_warnings: "1",
  preferred_chinese: "zh-TW",
  transcription_compute_type: "float16",
  transcription_output_format: "srt",
  transcription_use_vad: "1",
  transcription_max_line_length: "42",
  transcription_max_subtitle_duration: "6",
  transcription_merge_short_segments: "0",
  transcription_max_concurrent: "1",
  transcription_low_ram_behavior: "ask",
  transcription_request_timeout_s: "1800",
  youtube_notes_dir: "/notes",
};

// config.ts loads config.json at import, so plant the upgraded file first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-retired-settings-"));
const configDir = path.join(root, "config");
const configFile = path.join(configDir, "config.json");
const connections = [
  {
    id: "conn-grace",
    label: "Grace",
    provider: "local",
    apiKey: "grace-key",
    model: "glm",
    endpoint: "http://10.0.0.2:8001/v1",
    enabled: true,
    order: 0,
  },
];
const tasks = [
  {
    id: 5,
    source_lang: "Automatic",
    target_lang: "Traditional Chinese (Taiwan)",
    output_pattern: "{{name}}.{{lang_code}}.srt",
    lang_code: "chi",
    enabled: 1,
    prompt_override: "",
    created_at: "2026-10-04T02:27:27.743Z",
  },
];
fs.mkdirSync(configDir);
fs.writeFileSync(
  configFile,
  JSON.stringify({
    settings: {
      ...RETIRED,
      llm_connections: JSON.stringify(connections),
      active_connection_id: "conn-grace",
      transcription_backend_url: "http://10.0.0.3:8001",
      transcription_backend_token: "whisper-token",
      media_scanned: "1",
      scan_exclude_folders: "Movies,Shows",
      transcription_model: "large-v3",
    },
    tasks,
    _next_task_id: 6,
  }),
);
process.env.CONFIG_DIR = configDir;
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");
const { getConfigLoadFailure } = await import("./config.js");
const { getLogFilePath } = await import("./logger.js");
const { registerSettingsTasksRoutes } = await import("./routes/settings-tasks.js");

const app = express();
app.use(express.json());
registerSettingsTasksRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const saveSettings = async (body: Record<string, string>) => {
  const response = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

test("a config with removed settings still loads, keeps the rest and never shows them", async () => {
  assert.equal(getConfigLoadFailure(), null);
  const response = await fetch(`${base}/api/settings`);
  assert.equal(response.status, 200);
  const settings = await response.json();
  assert.deepEqual(
    Object.keys(RETIRED).filter((key) => key in settings),
    [],
  );
  assert.deepEqual(
    JSON.parse(settings.llm_connections).map(({ id, label, endpoint }: Record<string, string>) => ({
      id,
      label,
      endpoint,
    })),
    [{ id: "conn-grace", label: "Grace", endpoint: "http://10.0.0.2:8001/v1" }],
  );
  assert.equal(settings.transcription_backend_url, "http://10.0.0.3:8001");
  assert.equal(settings.media_scanned, "1");
  assert.equal(settings.scan_exclude_folders, "Movies,Shows");
  assert.equal(settings.transcription_model, "large-v3");
  assert.deepEqual(
    (await (await fetch(`${base}/api/tasks`)).json()).map(({ id }: { id: number }) => id),
    [5],
  );
});

test("one log line names each fixed setting saved with another value, and only those", () => {
  const lines = fs
    .readFileSync(getLogFilePath(), "utf8")
    .split("\n")
    .filter((line) => line.includes("These settings are fixed now"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /scan_mode selected → recursive, transcription_compute_type float16 → int8"/);
});

test("the next save drops removed settings from config.json and refuses them", async () => {
  const saved = await saveSettings({ context_window: "4", ...RETIRED });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.rejected.sort(), Object.keys(RETIRED).sort());

  const disk = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(disk.settings.context_window, "4");
  assert.deepEqual(
    Object.keys(RETIRED).filter((key) => key in disk.settings),
    [],
  );
  assert.equal(JSON.parse(disk.settings.llm_connections)[0].apiKey, "grace-key");
  assert.equal(disk.settings.transcription_backend_token, "whisper-token");
  assert.equal(disk.settings.media_scanned, "1");
});

test("saving the whole settings form rejects nothing and keeps the rest", async () => {
  const settings = await (await fetch(`${base}/api/settings`)).json();
  const saved = await saveSettings({ ...settings, scan_exclude_folders: "Movies" });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.rejected, []);

  const disk = JSON.parse(fs.readFileSync(configFile, "utf8")).settings;
  assert.deepEqual(
    Object.keys(RETIRED).filter((key) => key in disk),
    [],
  );
  assert.equal(disk.scan_exclude_folders, "Movies");
  assert.equal(disk.transcription_model, "large-v3");
});
