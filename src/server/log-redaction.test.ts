import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-log-redaction-"));
const urlUnsafeKey = "local-credential/+";
const configuredToken = "whisper-private-token";
const connectionKey = "stored-cloud-key";
Object.assign(process.env, {
  CONFIG_DIR: path.join(root, "config"),
  DATA_DIR: path.join(root, "data"),
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { getLogFilePath, logger } = await import("./logger.js");
const config = await import("./config.js");
const { default: db } = await import("./db.js");
config.setSettings({
  llm_connections: JSON.stringify([{ apiKey: connectionKey }, { apiKey: urlUnsafeKey }]),
  transcription_backend_token: configuredToken,
});

test("redacts once before console, JSON file, and database writes", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const metadata = {
    headers: { Authorization: "Bearer transient-auth", "x-api-key": "transient-api-key" },
    payload: [{ model: "whisper", apiKey: "transient-connection-key", detail: connectionKey }],
    prompt_tokens: 17,
    unrelated_key: "preserve this",
  };

  logger.warn(
    "system",
    `Credentials ${urlUnsafeKey} ${encodeURIComponent(urlUnsafeKey)} ${configuredToken}. Authorization: Basic dXNlcjpwYXNz`,
    23,
    metadata,
  );
  const saved = db.prepare("SELECT * FROM logs WHERE job_id = 23").get() as {
    message: string;
    job_id: number;
    meta: string;
  };
  const file = JSON.parse(fs.readFileSync(getLogFilePath(), "utf8").trim());
  const consoleOutput = String(warn.mock.calls[0]?.arguments[0]);
  const { local_time: localTime, ...fileMeta } = file.meta;
  assert.equal(typeof localTime, "string");
  assert.deepEqual(fileMeta, JSON.parse(saved.meta));
  assert.deepEqual(fileMeta, {
    headers: { Authorization: "[redacted]", "x-api-key": "[redacted]" },
    payload: [{ model: "whisper", apiKey: "[redacted]", detail: "[redacted]" }],
    prompt_tokens: 17,
    unrelated_key: "preserve this",
  });
  assert.equal(saved.job_id, 23);
  assert.equal(file.message, saved.message);
  assert.match(consoleOutput, /\[WARN\] \[system\] Credentials/);
  assert.ok(consoleOutput.endsWith(saved.message));
  for (const secret of [
    urlUnsafeKey,
    encodeURIComponent(urlUnsafeKey),
    configuredToken,
    connectionKey,
    "dXNlcjpwYXNz",
    "transient-auth",
  ]) {
    assert.ok(![consoleOutput, JSON.stringify(file), JSON.stringify(saved)].some((output) => output.includes(secret)));
  }
  assert.equal(metadata.headers.Authorization, "Bearer transient-auth");
});

test("a saved credential change refreshes redaction and keeps unrelated fields", (t) => {
  const info = t.mock.method(console, "log", () => {});
  config.setSettings({
    transcription_backend_token: "updated-whisper-credential",
    llm_connections: JSON.stringify([{ apiKey: "x" }]),
  });
  logger.info("system", "updated-whisper-credential x extra X-ray count=5 https://example.test/?page=ok");
  const output = String(info.mock.calls[0]?.arguments[0]);
  assert.ok(output.endsWith("[redacted] [redacted] extra X-ray count=5 https://example.test/?page=ok"));
});
