import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// db.ts and logger.ts open their files at import, so point DATA_DIR at a scratch folder first.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-logger-unwritable-"));
process.env.DATA_DIR = dataDir;
const logFile = path.join(dataDir, "app.log");

// A directory where app.log belongs makes every append fail, even for root.
function breakLogFile(): void {
  fs.rmSync(logFile, { recursive: true, force: true });
  fs.mkdirSync(logFile);
}

breakLogFile();
const { getLogs } = await import("./db.js");
const { logger } = await import("./logger.js");

test("a log file that cannot be written does not stop logging", () => {
  assert.doesNotThrow(() => logger.error("system", "volume is full"));
  assert.doesNotThrow(() => logger.info("system", "still running"));
  assert.deepEqual(
    getLogs({ limit: 2 }).map((row) => row.message),
    ["still running", "volume is full"],
  );
});

test("a failing log file is reported once until it can be written again", () => {
  fs.rmSync(logFile, { recursive: true, force: true });
  logger.info("system", "written");
  assert.match(fs.readFileSync(logFile, "utf8"), /"written"/);

  breakLogFile();
  const stderr = mock.method(console, "error", () => {});
  try {
    logger.info("system", "first line the file misses");
    logger.warn("system", "second line the file misses");
  } finally {
    stderr.mock.restore();
  }
  const notices = stderr.mock.calls.filter((call) => String(call.arguments[0]).includes(logFile));
  assert.equal(notices.length, 1);
});
