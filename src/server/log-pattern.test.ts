import { test } from "node:test";
import assert from "node:assert/strict";
import { logPattern } from "./log-pattern.js";

test("messages that differ only in numbers share a pattern", () => {
  assert.equal(
    logPattern("Queue stalled for 12s after 3 retries"),
    logPattern("Queue stalled for 9s after 41 retries"),
  );
  assert.equal(logPattern("Queue stalled for 12s after 3 retries"), "Queue stalled for #s after # retries");
});

test("messages that differ only in a file path share a pattern", () => {
  const a = logPattern("Translation failed for /media/Serenity/S01E01.srt: 429 Too Many Requests");
  const b = logPattern("Translation failed for /media/Anchor/S02E07.srt: 429 Too Many Requests");
  assert.equal(a, b);
  assert.equal(a, "Translation failed for <path>: # Too Many Requests");
  assert.equal(logPattern("Cannot read C:\\Media\\Anchor\\a.srt"), "Cannot read <path>");
});

test("different words stay different patterns", () => {
  assert.notEqual(logPattern("Download failed: timeout"), logPattern("Download failed: forbidden"));
  assert.notEqual(
    logPattern("Title sidecar write failed: /a/b — EACCES"),
    logPattern("Title sidecar write failed: /a/b — ENOSPC"),
  );
  assert.equal(logPattern("input/output ratio"), "input/output ratio");
});
