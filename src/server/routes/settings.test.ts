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
const { scanStartsQueue } = await import("../library-scan.js");
scanStartsQueue.enabled = false;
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
const postSettings = (body: Record<string, unknown>) =>
  fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
/** A save from a client that has just loaded the settings: its lists are based on what the server holds now. */
const saveSettings = async (body: Record<string, unknown>) =>
  postSettings({ _base_revisions: (await getSettings())._revisions, ...body });

const TOKEN = "fixture-whisper-token";

test("a saved secret is redacted and kept when the marker comes back", async () => {
  setSetting("transcription_backend_token", TOKEN);
  const settings = await getSettings();
  assert.equal(settings.transcription_backend_token, "__SUBSMELT_SECRET_REDACTED__");
  assert.doesNotMatch(JSON.stringify(settings), new RegExp(TOKEN));

  assert.equal((await saveSettings({ ...settings, dashboard_sort_dir: "asc" })).status, 200);
  assert.equal(getSetting("transcription_backend_token"), TOKEN);

  await saveSettings({ transcription_backend_token: "fixture-new-token" });
  assert.equal(getSetting("transcription_backend_token"), "fixture-new-token");
  await saveSettings({ transcription_backend_token: "" });
  assert.equal(getSetting("transcription_backend_token"), "");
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
  const contextWindow = getSetting("context_window");
  const cases: [string, string, RegExp][] = [
    ["context_window", "101", /context_window must be a whole number from 0 to 100/],
    ["context_window", "-5", /context_window/],
    ["context_window", "2.5", /context_window/],
    ["context_window", "", /context_window/],
    ["request_timeout_s", "0", /request_timeout_s must be a whole number from 10 to 7200/],
    ["parallel_chunks", "33", /parallel_chunks/],
    ["scan_hold_limit", "abc", /scan_hold_limit/],
    // Readers use parseInt/parseFloat, which read "1e2" as 1 and "0x10" as 0.
    ["request_timeout_s", "1e2", /request_timeout_s/],
    ["context_window", "0x10", /context_window/],
    ["context_window", " 20", /context_window/],
    ["context_window", "20.0", /context_window/],
    ["context_window", "Infinity", /context_window/],
  ];
  for (const [key, value, error] of cases) {
    const res = await saveSettings({ [key]: value, model: "should-not-save" });
    assert.equal(res.status, 400, `${key}=${JSON.stringify(value)}`);
    assert.match((await res.json()).error, error);
  }
  assert.notEqual(getSetting("model"), "should-not-save");
  assert.equal(getSetting("context_window"), contextWindow);
});

test("in-range numbers save, and an out-of-range value already stored does not block unrelated saves", async () => {
  const res = await saveSettings({
    context_window: "40",
    request_timeout_s: "600",
    scan_hold_limit: "0",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(["context_window", "request_timeout_s", "scan_hold_limit"].map(getSetting), ["40", "600", "0"]);

  setSetting("context_window", "500");
  assert.equal((await saveSettings({ context_window: "500", transcription_model: "unrelated-edit" })).status, 200);
  assert.equal(getSetting("transcription_model"), "unrelated-edit");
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
  const polling = { running: true, pollIntervalMinutes: 1 };
  const paused = { running: false, pollIntervalMinutes: 0 };

  try {
    addMedia("First");
    assert.equal((await saveSettings({ auto_scan_interval: "1" })).status, 200);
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
    assert.equal((await saveSettings({ watcher_paused: "0", auto_scan_interval: "30" })).status, 200);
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

test("a connection moved to another server does not take its saved API key along", async () => {
  const savedKey = "sk-serenity-fixture";
  setSetting(
    "llm_connections",
    JSON.stringify([
      {
        id: "serenity",
        label: "Serenity",
        provider: "local",
        apiKey: savedKey,
        model: "m",
        endpoint: "http://192.168.1.5:8000/v1",
        enabled: true,
        order: 0,
      },
    ]),
  );
  const [shown] = JSON.parse((await getSettings()).llm_connections);
  const save = (connection: Record<string, unknown>) =>
    saveSettings({ llm_connections: JSON.stringify([{ ...shown, ...connection }]) });
  const stored = () => {
    const [connection] = JSON.parse(getSetting("llm_connections"));
    return { endpoint: connection.endpoint, apiKey: connection.apiKey };
  };

  const moved = await save({ endpoint: "http://elsewhere.example:8000/v1" });
  assert.equal(moved.status, 400);
  assert.match((await moved.json()).error, /"Serenity".*Enter the key again/);
  assert.deepEqual(stored(), { endpoint: "http://192.168.1.5:8000/v1", apiKey: savedKey });

  assert.equal((await save({ endpoint: "http://192.168.1.5:8000/v2" })).status, 200);
  assert.deepEqual(stored(), { endpoint: "http://192.168.1.5:8000/v2", apiKey: savedKey });

  assert.equal((await save({ endpoint: "http://192.168.1.6:8000/v1", apiKey: "sk-anchor-fixture" })).status, 200);
  assert.deepEqual(stored(), { endpoint: "http://192.168.1.6:8000/v1", apiKey: "sk-anchor-fixture" });
});

test("a local connection saved with a blank endpoint keeps its key on later saves", async () => {
  const savedKey = "sk-serenity-fixture";
  setSetting(
    "llm_connections",
    JSON.stringify([
      {
        id: "serenity",
        label: "Serenity",
        provider: "local",
        apiKey: savedKey,
        model: "m",
        endpoint: "",
        enabled: true,
        order: 0,
      },
    ]),
  );
  const [shown] = JSON.parse((await getSettings()).llm_connections);
  const save = (connection: Record<string, unknown>) =>
    saveSettings({ llm_connections: JSON.stringify([{ ...shown, ...connection }]) });
  const storedKey = () => JSON.parse(getSetting("llm_connections"))[0].apiKey;

  assert.equal((await save({ model: "m2" })).status, 200);
  assert.equal(storedKey(), savedKey);
  assert.equal((await save({ endpoint: "http://localhost:8000/v1", model: "m3" })).status, 200);
  assert.equal(storedKey(), savedKey);
  assert.equal((await save({ endpoint: "http://elsewhere.example:8000/v1" })).status, 400);
});

test("a token edit from a stale tab cannot replace or clear another server's token", async (t) => {
  for (const provider of ["whisper", "scribecrate"]) {
    const server = `${provider}_backend_url`;
    const secret = `${provider}_backend_token`;
    const previous = { server: getSetting(server), secret: getSetting(secret) };
    t.after(() => {
      setSetting(server, previous.server);
      setSetting(secret, previous.secret);
    });
    const current = "http://new.example:9000";
    const original = "http://old.example:9000";
    setSetting(server, current);
    setSetting(secret, "current-token");
    for (const token of ["stale-token", ""]) {
      const response = await postSettings({ [secret]: token, _speech_token_urls: { [secret]: original } });
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.match(body.invalid[secret], /Reload Settings/);
      assert.doesNotMatch(JSON.stringify(body), /stale-token|current-token|\.example/);
      assert.equal(getSetting(secret), "current-token");
      assert.equal(getSetting(server), current);
    }
    const response = await postSettings({ [secret]: "updated-token", _speech_token_urls: { [secret]: current } });
    assert.equal(response.status, 200);
    assert.equal(getSetting(secret), "updated-token");
  }
});

test("a backend URL moved to another server does not take its saved secret along", async () => {
  for (const [url, secret] of [
    ["transcription_backend_url", "transcription_backend_token"],
    ["whisper_backend_url", "whisper_backend_token"],
    ["scribecrate_backend_url", "scribecrate_backend_token"],
  ]) {
    try {
      setSetting(url, "http://192.168.1.40:9000");
      setSetting(secret, "fixture-secret");

      for (const body of [
        { [url]: "http://elsewhere.example:9000" },
        { [url]: "http://elsewhere.example:9000", [secret]: "__SUBSMELT_SECRET_REDACTED__" },
      ]) {
        const moved = await saveSettings(body);
        assert.equal(moved.status, 400, url);
        assert.match((await moved.json()).error, /Enter it again, or clear it/);
        assert.equal(getSetting(url), "http://192.168.1.40:9000");
      }

      assert.equal((await saveSettings({ [url]: "http://192.168.1.40:9000/" })).status, 200);
      assert.equal(getSetting(secret), "fixture-secret");

      assert.equal(
        (await saveSettings({ [url]: "http://192.168.1.41:9000", [secret]: "fixture-secret-2" })).status,
        200,
      );
      assert.equal(getSetting(secret), "fixture-secret-2");

      assert.equal((await saveSettings({ [url]: "http://192.168.1.42:9000", [secret]: "" })).status, 200);
      assert.deepEqual([getSetting(url), getSetting(secret)], ["http://192.168.1.42:9000", ""]);
    } finally {
      setSetting(url, "");
      setSetting(secret, "");
    }
  }
});

test("speech tabs keep separate credentials across active switches and whole-form saves", async (t) => {
  const whisper = "http://whisper.test:8001";
  const scribe = "https://scribe.test";
  const secret = "fixture-scribe-token";
  t.after(() => {
    setSetting("transcription_provider", "whisper");
    for (const provider of ["whisper", "scribecrate"]) {
      setSetting(provider + "_backend_url", "");
      setSetting(provider + "_backend_token", "");
    }
  });
  assert.equal(
    (await saveSettings({ transcription_backend_url: whisper, transcription_backend_token: TOKEN })).status,
    200,
  );
  assert.equal(
    (await saveSettings({ scribecrate_backend_url: scribe, scribecrate_backend_token: secret })).status,
    200,
  );
  const form = await getSettings();
  assert.equal(form.transcription_backend_url, whisper);
  assert.equal(form.whisper_backend_url, whisper);
  assert.equal(form.scribecrate_backend_url, scribe);
  for (const key of ["whisper_backend_token", "scribecrate_backend_token", "transcription_backend_token"]) {
    assert.equal(form[key], "__SUBSMELT_SECRET_REDACTED__");
  }
  assert.doesNotMatch(JSON.stringify(form), /fixture-(whisper|scribe)-token/);

  const switchForm = { ...form, transcription_provider: "scribecrate" };
  assert.equal((await saveSettings(switchForm)).status, 200);
  // A lost response may cause the same form to be sent a second time.
  assert.equal((await saveSettings(switchForm)).status, 200);
  assert.equal(getSetting("transcription_backend_url"), scribe);
  assert.equal(getSetting("transcription_backend_token"), secret);
  // A provider change via the previous UI echoes only the old active pair.
  const legacy = {
    transcription_provider: "whisper",
    transcription_backend_url: scribe,
    transcription_backend_token: form.transcription_backend_token,
  };
  assert.equal((await saveSettings(legacy)).status, 200);
  assert.equal(getSetting("transcription_backend_url"), whisper);
  assert.equal(getSetting("transcription_backend_token"), TOKEN);

  // Origin validation must check the destination's saved token, even on a switch.
  const attempt = await saveSettings({
    transcription_provider: "scribecrate",
    transcription_backend_url: "https://other.test",
  });
  assert.equal(attempt.status, 400);
  assert.equal(getSetting("transcription_provider"), "whisper");
  assert.equal(getSetting("scribecrate_backend_url"), scribe);
  assert.equal(getSetting("scribecrate_backend_token"), secret);
  const clear = await saveSettings({ scribecrate_backend_token: "" });
  assert.equal(clear.status, 200);
  assert.equal(getSetting("scribecrate_backend_token"), "");
  assert.equal(getSetting("transcription_backend_token"), TOKEN);
});

test("a connection switched to another provider does not take its saved API key along", async () => {
  const saved = {
    id: "serenity",
    label: "Serenity",
    apiKey: "sk-serenity-fixture",
    model: "m",
    endpoint: "http://192.168.1.5:8000/v1",
    enabled: true,
    order: 0,
  };
  const stored = () => {
    const [connection] = JSON.parse(getSetting("llm_connections"));
    return { provider: connection.provider, apiKey: connection.apiKey };
  };
  for (const [from, to] of [
    ["local", "openai"],
    ["local", "anthropic"],
    ["openai", "local"],
  ]) {
    setSetting("llm_connections", JSON.stringify([{ ...saved, provider: from }]));
    const [shown] = JSON.parse((await getSettings()).llm_connections);
    const save = (connection: Record<string, unknown>) =>
      saveSettings({ llm_connections: JSON.stringify([{ ...shown, ...connection }]) });

    const switched = await save({ provider: to });
    assert.equal(switched.status, 400, `${from} to ${to}`);
    assert.match((await switched.json()).error, /"Serenity".*Enter the key again/);
    assert.deepEqual(stored(), { provider: from, apiKey: saved.apiKey });

    assert.equal((await save({ provider: to, apiKey: "sk-anchor-fixture" })).status, 200);
    assert.deepEqual(stored(), { provider: to, apiKey: "sk-anchor-fixture" });
  }
});

test("a Whisper token saved before any URL goes to the first URL", async () => {
  try {
    setSetting("transcription_backend_url", "");
    setSetting("transcription_backend_token", "fixture-secret");

    for (const body of [
      { transcription_backend_url: "http://192.168.1.40:9000" },
      {
        transcription_backend_url: "http://192.168.1.40:9000",
        transcription_backend_token: "__SUBSMELT_SECRET_REDACTED__",
      },
    ]) {
      setSetting("transcription_backend_url", "");
      assert.equal((await saveSettings(body)).status, 200);
      assert.deepEqual(
        [getSetting("transcription_backend_url"), getSetting("transcription_backend_token")],
        ["http://192.168.1.40:9000", "fixture-secret"],
      );
    }

    const cleared = await saveSettings({ transcription_backend_url: "" });
    assert.equal(cleared.status, 400);
    assert.equal(getSetting("transcription_backend_url"), "http://192.168.1.40:9000");
  } finally {
    setSetting("transcription_backend_url", "");
    setSetting("transcription_backend_token", "");
  }
});

test("a refused request names each refused key and why, so the client can save the others", async () => {
  const contextWindow = getSetting("context_window");
  const res = await saveSettings({ parallel_chunks: "33", context_window: "7" });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.deepEqual(Object.keys(body.invalid), ["parallel_chunks"]);
  assert.match(body.invalid.parallel_chunks, /from 1 to 32/);
  assert.equal(getSetting("context_window"), contextWindow);

  const folder = await saveSettings({ youtube_download_dir: "../outside", context_window: "7" });
  assert.equal(folder.status, 400);
  assert.deepEqual(Object.keys((await folder.json()).invalid), ["youtube_download_dir"]);
});

const LISTS = ["llm_connections", "correction_rule_sets", "scan_profiles"];
const rules = (replace: string) =>
  JSON.stringify([
    {
      id: "names",
      name: "Names",
      enabled: true,
      paths: [""],
      rules: [
        {
          id: "r1",
          find: "Serenity",
          replace,
          stage: "output",
          match: "word",
          caseSensitive: true,
          enabled: true,
          languages: [],
        },
      ],
    },
  ]);

test("each whole-list setting has a revision, and no scalar setting has one", async () => {
  const { _revisions } = await getSettings();
  assert.deepEqual(Object.keys(_revisions).sort(), [...LISTS].sort());
  for (const key of LISTS) assert.match(_revisions[key], /^\w+$/);
});

test("a list saved on the revision it was loaded from is written and its new revision returned", async () => {
  const before = (await getSettings())._revisions.correction_rule_sets;
  const res = await postSettings({
    correction_rule_sets: rules("Sereniti"),
    _base_revisions: { correction_rule_sets: before },
  });
  assert.equal(res.status, 200);
  const { revisions } = await res.json();
  assert.notEqual(revisions.correction_rule_sets, before);
  assert.equal(revisions.correction_rule_sets, (await getSettings())._revisions.correction_rule_sets);
  assert.equal(getSetting("correction_rule_sets"), rules("Sereniti"));
});

test("a list saved on an old revision is refused with the current value, and nothing in the request is written", async () => {
  const stale = (await getSettings())._revisions.correction_rule_sets;
  assert.equal((await saveSettings({ correction_rule_sets: rules("Elsewhere") })).status, 200);
  const contextWindow = getSetting("context_window");
  const res = await postSettings({
    correction_rule_sets: rules("Mine"),
    context_window: contextWindow === "3" ? "4" : "3",
    _base_revisions: { correction_rule_sets: stale },
  });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.code, "changed_elsewhere");
  assert.deepEqual(Object.keys(body.current), ["correction_rule_sets"]);
  assert.equal(body.current.correction_rule_sets.value, rules("Elsewhere"));
  assert.equal(body.current.correction_rule_sets.revision, (await getSettings())._revisions.correction_rule_sets);
  assert.equal(getSetting("correction_rule_sets"), rules("Elsewhere"));
  assert.equal(getSetting("context_window"), contextWindow);
});

test("a list saved without a revision counts as stale, unless it changes nothing", async () => {
  assert.equal((await saveSettings({ correction_rule_sets: rules("Kept") })).status, 200);
  const missing = await postSettings({ correction_rule_sets: rules("Blind") });
  assert.equal(missing.status, 409);
  assert.equal(getSetting("correction_rule_sets"), rules("Kept"));
  assert.equal((await postSettings({ correction_rule_sets: rules("Kept") })).status, 200);
  assert.equal((await postSettings({ context_window: "2" })).status, 200);
  assert.equal(getSetting("context_window"), "2");
});

test("a refused connection list shows the current list with its keys redacted", async () => {
  const connection = {
    id: "cloud",
    label: "Cloud",
    provider: "openai",
    model: "m",
    endpoint: "",
    apiKey: "fixture-cloud-key",
  };
  assert.equal((await saveSettings({ llm_connections: JSON.stringify([connection]) })).status, 200);
  const res = await postSettings({
    llm_connections: JSON.stringify([{ ...connection, label: "Stale", apiKey: "__SUBSMELT_SECRET_REDACTED__" }]),
    _base_revisions: { llm_connections: "stale" },
  });
  assert.equal(res.status, 409);
  const text = await res.text();
  assert.doesNotMatch(text, /fixture-cloud-key/);
  const [shown] = JSON.parse(JSON.parse(text).current.llm_connections.value);
  assert.equal(shown.label, "Cloud");
  assert.equal(shown.apiKey, "__SUBSMELT_SECRET_REDACTED__");
  assert.equal(JSON.parse(getSetting("llm_connections"))[0].apiKey, "fixture-cloud-key");
  assert.equal((await saveSettings({ llm_connections: "[]" })).status, 200);
});

test("a list saved on the current revision keeps a key typed into it", async () => {
  const connection = { id: "cloud", label: "Cloud", provider: "openai", model: "m", endpoint: "", apiKey: "" };
  assert.equal((await saveSettings({ llm_connections: JSON.stringify([connection]) })).status, 200);
  const { _revisions } = await getSettings();
  const renamed = { ...connection, label: "Renamed", apiKey: "fixture-typed-key" };
  const res = await postSettings({ llm_connections: JSON.stringify([renamed]), _base_revisions: _revisions });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(getSetting("llm_connections"))[0].apiKey, "fixture-typed-key");
  assert.equal((await saveSettings({ llm_connections: "[]" })).status, 200);
});

test("a page loaded before list revisions still saves its other settings, and is told to reload for its list", async () => {
  assert.equal((await saveSettings({ correction_rule_sets: rules("Kept") })).status, 200);
  const contextWindow = getSetting("context_window") === "3" ? "4" : "3";
  const res = await postSettings({ correction_rule_sets: rules("Old page"), context_window: contextWindow });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /Reload the page/);
  assert.equal(getSetting("correction_rule_sets"), rules("Kept"));
  assert.equal(getSetting("context_window"), contextWindow);
});
