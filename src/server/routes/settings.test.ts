import { after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";

// config.ts, db.ts and logger.ts read these at import, so point them at a scratch folder first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-settings-route-"));
process.env.CONFIG_DIR = path.join(root, "config");
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");
const { getSetting, setSetting } = await import("../config.js");
const { registerSettingsTasksRoutes } = await import("./settings-tasks.js");
const { registerWatcherRoutes } = await import("./watcher.js");
const { registerJobsRoutes } = await import("./jobs.js");
const { syncWatcher } = await import("../watcher.js");
const { getJobs } = await import("../db.js");

const app = express();
app.use(express.json());
registerSettingsTasksRoutes(app);
registerWatcherRoutes(app);
registerJobsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const getSettings = async () => (await fetch(`${base}/api/settings`)).json();
const saveSettings = (body: Record<string, unknown>) =>
  fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const WEBHOOK = "https://discord.com/api/webhooks/123/secret-token";

test("the webhook URL, which carries its token, is redacted and kept when the marker comes back", async () => {
  setSetting("notify_webhook_url", WEBHOOK);
  const settings = await getSettings();
  assert.equal(settings.notify_webhook_url, "__SUBSMELT_SECRET_REDACTED__");
  assert.doesNotMatch(JSON.stringify(settings), /secret-token/);

  assert.equal((await saveSettings({ ...settings, notify_format: "discord" })).status, 200);
  assert.equal(getSetting("notify_webhook_url"), WEBHOOK);

  await saveSettings({ notify_webhook_url: "https://hooks.slack.com/services/new" });
  assert.equal(getSetting("notify_webhook_url"), "https://hooks.slack.com/services/new");
  await saveSettings({ notify_webhook_url: "" });
  assert.equal(getSetting("notify_webhook_url"), "");
});

test("malformed connection settings stay private and recover through a valid save", async () => {
  const oldModel = getSetting("model");
  for (const invalid of ['{"apiKey":"fixture-key"}', '[{"apiKey":"fixture-key"}', '["fixture-key"]']) {
    setSetting("llm_connections", invalid);
    const settings = await getSettings();
    assert.equal(settings.llm_connections, "[]");
    assert.doesNotMatch(JSON.stringify(settings), /fixture-key/);
    assert.equal((await saveSettings({ ...settings, temperature: ".4" })).status, 200);
    assert.equal(getSetting("llm_connections"), invalid);
    const refused = await saveSettings({ llm_connections: invalid, model: "must-not-save" });
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /llm_connections/);
    assert.equal(getSetting("model"), oldModel);
  }
  assert.equal((await saveSettings({ llm_connections: { apiKey: "fixture-key" } })).status, 400);
  assert.equal(
    (await saveSettings({ llm_connections: JSON.stringify([{ id: "local", model: "recovered" }]) })).status,
    200,
  );
  assert.equal(JSON.parse((await getSettings()).llm_connections)[0].model, "recovered");

  // Old records may omit fields that the server supplies from defaults.
  setSetting(
    "llm_connections",
    JSON.stringify([{ id: "old", model: "local-model", apiKey: "fixture-key", extra: { apiKey: "extra-key" } }]),
  );
  const settings = await getSettings();
  assert.doesNotMatch(JSON.stringify(settings), /fixture-key|extra-key/);
  const connections = JSON.parse(settings.llm_connections);
  assert.equal(connections[0].provider, "local");
  assert.equal(connections[0].model, "local-model");
  assert.equal(connections[0].apiKey, "__SUBSMELT_SECRET_REDACTED__");
  connections[0].label = "Repaired local connection";
  assert.equal((await saveSettings({ llm_connections: JSON.stringify(connections) })).status, 200);
  assert.equal(JSON.parse(getSetting("llm_connections"))[0].apiKey, "fixture-key");
  assert.equal((await saveSettings({ llm_connections: "[]" })).status, 200);
});

test("a connection's own temperature saves, comes back, and is refused outside 0 to 2", async () => {
  const connection = { id: "serenity", provider: "local", model: "m", endpoint: "http://llm.test/v1" };
  const save = (temperature: unknown) =>
    saveSettings({ llm_connections: JSON.stringify([{ ...connection, temperature }]) });

  assert.equal((await save(0.6)).status, 200);
  assert.equal(JSON.parse((await getSettings()).llm_connections)[0].temperature, 0.6);

  for (const invalid of [2.5, -0.1, "0.6", null]) {
    const refused = await save(invalid);
    assert.equal(refused.status, 400, JSON.stringify(invalid));
    assert.match((await refused.json()).error, /llm_connections/);
  }
  assert.equal(JSON.parse(getSetting("llm_connections"))[0].temperature, 0.6);

  // Leaving the field empty sends no temperature, which clears it.
  assert.equal((await save(undefined)).status, 200);
  assert.equal("temperature" in JSON.parse((await getSettings()).llm_connections)[0], false);

  // A connection saved before the field existed reads as having none.
  setSetting("llm_connections", JSON.stringify([connection]));
  assert.equal("temperature" in JSON.parse((await getSettings()).llm_connections)[0], false);
  assert.equal((await saveSettings({ llm_connections: "[]" })).status, 200);
});

test("a connection's own parallel chunks save, come back, and are refused outside 1 to 32", async () => {
  const connection = { id: "spark", provider: "local", model: "m", endpoint: "http://llm.test/v1" };
  const save = (parallelChunks: unknown) =>
    saveSettings({ llm_connections: JSON.stringify([{ ...connection, parallelChunks }]) });

  assert.equal((await save(16)).status, 200);
  assert.equal(JSON.parse((await getSettings()).llm_connections)[0].parallelChunks, 16);

  for (const invalid of [0, 33, 2.5, "8", null]) {
    const refused = await save(invalid);
    assert.equal(refused.status, 400, JSON.stringify(invalid));
    assert.match((await refused.json()).error, /llm_connections/);
  }
  assert.equal(JSON.parse(getSetting("llm_connections"))[0].parallelChunks, 16);

  // Leaving the field empty sends no value, which clears it.
  assert.equal((await save(undefined)).status, 200);
  assert.equal("parallelChunks" in JSON.parse((await getSettings()).llm_connections)[0], false);
  assert.equal((await saveSettings({ llm_connections: "[]" })).status, 200);
});

test("the global parallel chunks accepts up to 32", async () => {
  assert.equal((await saveSettings({ parallel_chunks: "32" })).status, 200);
  assert.equal(getSetting("parallel_chunks"), "32");
  const refused = await saveSettings({ parallel_chunks: "33" });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /parallel_chunks must be a whole number from 1 to 32/);
  assert.equal((await saveSettings({ parallel_chunks: "4" })).status, 200);
});

test("out-of-range numeric settings are refused with the allowed range, and nothing in the request is saved", async () => {
  const cases: [string, string, RegExp][] = [
    ["chunk_size", "0", /chunk_size must be a whole number from 1 to 500/],
    ["chunk_size", "-5", /chunk_size/],
    ["chunk_size", "2.5", /chunk_size/],
    ["chunk_size", "", /chunk_size/],
    ["request_timeout_s", "0", /request_timeout_s must be a whole number from 10 to 7200/],
    ["parallel_chunks", "33", /parallel_chunks/],
    ["temperature", "3", /temperature must be a number from 0 to 2/],
    ["temperature", "abc", /temperature/],
    ["transcription_max_concurrent", "0", /transcription_max_concurrent/],
    // Readers use parseInt/parseFloat, which read "1e2" as 1 and "0x10" as 0.
    ["request_timeout_s", "1e2", /request_timeout_s/],
    ["chunk_size", "0x10", /chunk_size/],
    ["chunk_size", " 20", /chunk_size/],
    ["chunk_size", "20.0", /chunk_size/],
    ["temperature", "1e-1", /temperature/],
    ["temperature", "Infinity", /temperature/],
  ];
  for (const [key, value, error] of cases) {
    const res = await saveSettings({ [key]: value, model: "should-not-save" });
    assert.equal(res.status, 400, `${key}=${JSON.stringify(value)}`);
    assert.match((await res.json()).error, error);
  }
  assert.notEqual(getSetting("model"), "should-not-save");
  assert.equal(getSetting("chunk_size"), "20");
});

test("in-range numbers save, and an out-of-range value already stored does not block unrelated saves", async () => {
  const res = await saveSettings({
    chunk_size: "40",
    temperature: ".7",
    request_timeout_s: "600",
    context_window: "0",
    transcription_max_line_length: "0",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(
    ["chunk_size", "temperature", "request_timeout_s", "context_window", "transcription_max_line_length"].map(
      getSetting,
    ),
    ["40", ".7", "600", "0", "0"],
  );

  setSetting("chunk_size", "0");
  assert.equal((await saveSettings({ chunk_size: "0", model: "unrelated-edit" })).status, 200);
  assert.equal(getSetting("model"), "unrelated-edit");
});

test("polling-only monitoring queues new media, pauses and keeps its cadence on resume", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const media = process.env.MEDIA_DIR!;
  fs.mkdirSync(media);
  const addMedia = (name: string) => {
    fs.writeFileSync(path.join(media, `${name}.mkv`), "video");
    fs.writeFileSync(path.join(media, `${name}.srt`), "1\n00:00:01,000 --> 00:00:03,000\nHello\n");
  };
  const hasJob = (name: string) => getJobs().some((job) => path.basename(job.srt_path) === `${name}.srt`);
  const waitForJob = async (name: string) => {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && !hasJob(name)) await delay(15);
    assert.ok(hasJob(name));
  };
  // A scheduled scan reports when it runs next; without one there is no next scan.
  const scheduled = ({ nextScanAt, ...rest }: Record<string, unknown>) => {
    if (rest.pollIntervalMinutes === 0) assert.equal(nextScanAt, null);
    else {
      const ahead = Date.parse(String(nextScanAt)) - Date.now();
      assert.ok(ahead > 0 && ahead <= Number(rest.pollIntervalMinutes) * 60_000, `next scan ${String(nextScanAt)}`);
    }
    return rest;
  };
  const status = async () => scheduled(await (await fetch(`${base}/api/watcher/status`)).json());
  const control = async (action: "start" | "stop") => {
    const response = await fetch(`${base}/api/watcher/${action}`, { method: "POST" });
    assert.equal(response.status, 200);
    return scheduled(await response.json());
  };
  const queueRunning = async () => (await (await fetch(`${base}/api/queue/status`)).json()).watcherRunning;
  const polling = { enabled: true, running: true, fileEvents: "off", pollIntervalMinutes: 1 };
  const paused = { enabled: false, running: false, fileEvents: "off", pollIntervalMinutes: 0 };

  try {
    addMedia("First");
    assert.equal((await saveSettings({ auto_scan_interval: "1", auto_translate: "0" })).status, 200);
    assert.deepEqual(await status(), polling);
    assert.equal((await getSettings())._watcher_running, true);
    assert.equal(await queueRunning(), true);

    // An unrelated save must leave the interval already in progress alone.
    t.mock.timers.tick(30_000);
    await saveSettings({ monthly_token_budget: "10" });
    t.mock.timers.tick(30_000);
    await waitForJob("First");

    assert.deepEqual(await control("stop"), { ok: true, ...paused });
    assert.equal(getSetting("watcher_paused"), "1");
    assert.equal(getSetting("auto_scan_interval"), "1");
    assert.equal((await getSettings())._watcher_running, false);
    assert.equal(await queueRunning(), false);

    addMedia("While paused");
    syncWatcher(); // Boot uses the same config reconciliation.
    t.mock.timers.tick(120_000);
    await delay(75);
    assert.deepEqual(await status(), paused);
    assert.equal(hasJob("While paused"), false);

    assert.deepEqual(await control("start"), { ok: true, ...polling });
    assert.equal(getSetting("watch_enabled"), "0");
    t.mock.timers.tick(60_000);
    await waitForJob("While paused");
  } finally {
    await control("stop");
    t.mock.timers.reset();
  }
});

test("a failed settings write leaves polling configured and can be retried", async () => {
  const configFile = path.join(process.env.CONFIG_DIR!, "config.json");
  const tmpPath = `${configFile}.tmp`;
  const savedInterval = () => JSON.parse(fs.readFileSync(configFile, "utf8")).settings.auto_scan_interval;
  const pollInterval = async () => (await (await fetch(`${base}/api/watcher/status`)).json()).pollIntervalMinutes;
  const disablePolling = { auto_scan_interval: "0" };

  try {
    assert.equal(
      (await saveSettings({ watch_enabled: "0", watcher_paused: "0", auto_scan_interval: "30" })).status,
      200,
    );
    assert.equal(await pollInterval(), 30);

    fs.mkdirSync(tmpPath);
    try {
      assert.equal((await saveSettings(disablePolling)).status, 500);
      assert.equal((await getSettings()).auto_scan_interval, "30");
      assert.equal(savedInterval(), "30");
      assert.equal(await pollInterval(), 30);
    } finally {
      fs.rmdirSync(tmpPath);
    }

    assert.equal((await saveSettings(disablePolling)).status, 200);
    assert.equal((await getSettings()).auto_scan_interval, "0");
    assert.equal(savedInterval(), "0");
    assert.equal(await pollInterval(), 0);
  } finally {
    setSetting("auto_scan_interval", "0");
    syncWatcher();
  }
});
