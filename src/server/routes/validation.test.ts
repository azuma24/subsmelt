import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_LOG_LIMIT,
  parseBoundedNonNegativeInt,
  parseLogsQuery,
  parsePositiveInteger,
  parsePositiveIntegerArray,
  parseTaskUpdate,
  validateOutputPattern,
} from "./validation.js";

test("parseBoundedNonNegativeInt applies fallback and maximum", () => {
  assert.equal(parseBoundedNonNegativeInt(undefined, 100, MAX_LOG_LIMIT), 100);
  assert.equal(parseBoundedNonNegativeInt("-1", 100, MAX_LOG_LIMIT), 100);
  assert.equal(parseBoundedNonNegativeInt("not-a-number", 100, MAX_LOG_LIMIT), 100);
  assert.equal(parseBoundedNonNegativeInt("999999", 100, MAX_LOG_LIMIT), MAX_LOG_LIMIT);
  assert.equal(parseBoundedNonNegativeInt("25", 100, MAX_LOG_LIMIT), 25);
});

test("parsePositiveInteger rejects unsafe and non-positive values", () => {
  assert.equal(parsePositiveInteger(1), 1);
  assert.equal(parsePositiveInteger("42"), 42);
  assert.equal(parsePositiveInteger(0), null);
  assert.equal(parsePositiveInteger("-1"), null);
  assert.equal(parsePositiveInteger("1.5"), null);
  assert.equal(parsePositiveInteger(Number.MAX_SAFE_INTEGER + 1), null);
});

test("parsePositiveIntegerArray rejects malformed values and deduplicates", () => {
  assert.deepEqual(parsePositiveIntegerArray([3, "2", 3]), [3, 2]);
  assert.equal(parsePositiveIntegerArray("1,2"), null);
  assert.equal(parsePositiveIntegerArray([1, 0]), null);
  assert.equal(parsePositiveIntegerArray([1, "bad"]), null);
});
test("parseTaskUpdate keeps only the editable task fields", () => {
  assert.deepEqual(
    parseTaskUpdate({ id: 99, created_at: "x", target_lang: "Deutsch", enabled: 0, prompt_override: "" }),
    { ok: true, value: { target_lang: "Deutsch", enabled: 0, prompt_override: "" } },
  );
});

test("parseTaskUpdate rejects editable fields of the wrong type", () => {
  assert.deepEqual(parseTaskUpdate({ output_pattern: 5 }), { ok: false, error: "output_pattern must be a string" });
  assert.deepEqual(parseTaskUpdate({ enabled: "0" }), { ok: false, error: "enabled must be 0 or 1" });
  assert.deepEqual(parseTaskUpdate({ lang_code: "" }), { ok: false, error: "lang_code must not be empty" });
  assert.deepEqual(parseTaskUpdate(["French"]), { ok: false, error: "Request body must be a JSON object" });
});

test("validateOutputPattern accepts filename templates and defaults, rejects media-folder escapes", () => {
  assert.equal(validateOutputPattern("{{name}}.{{lang_code}}.srt").ok, true);
  assert.deepEqual(validateOutputPattern(""), { ok: true, value: "{{name}}.{{lang_code}}.srt" });
  assert.equal(validateOutputPattern("sub/{{name}}.{{lang_code}}.srt").ok, true);
  assert.equal(validateOutputPattern("../../../etc/{{name}}.srt").ok, false);
  assert.equal(validateOutputPattern("/etc/subtitles/{{name}}.srt").ok, false);
  assert.equal(validateOutputPattern("..\\{{name}}.srt").ok, false);
  assert.deepEqual(parseTaskUpdate({ output_pattern: "../../{{name}}.srt" }), {
    ok: false,
    error: "output_pattern must stay inside the media folder",
  });
});

test("parseLogsQuery reads the log filters", () => {
  assert.deepEqual(
    parseLogsQuery({
      level: "error",
      category: "queue",
      job_id: "7",
      from: "2026-12-02T10:00:00Z",
      to: "2026-12-02T11:00:00.000Z",
      pattern: "Queue stalled for #s",
      limit: "25",
      offset: "50",
    }),
    {
      ok: true,
      value: {
        level: "error",
        category: "queue",
        jobId: 7,
        from: "2026-12-02T10:00:00.000Z",
        to: "2026-12-02T11:00:00.000Z",
        pattern: "Queue stalled for #s",
        limit: 25,
        offset: 50,
      },
    },
  );
  assert.deepEqual(parseLogsQuery({}), {
    ok: true,
    value: {
      level: undefined,
      category: undefined,
      jobId: undefined,
      from: undefined,
      to: undefined,
      pattern: undefined,
      limit: 100,
      offset: 0,
    },
  });
});

test("parseLogsQuery refuses a time bound that is not an ISO timestamp", () => {
  assert.deepEqual(parseLogsQuery({ from: "yesterday" }), { ok: false, error: "from must be an ISO timestamp" });
  assert.deepEqual(parseLogsQuery({ to: "1733130000000" }), { ok: false, error: "to must be an ISO timestamp" });
});

test("parseLogsQuery rejects repeated or nested query values", () => {
  assert.deepEqual(parseLogsQuery({ level: ["error", "warn"] }), { ok: false, error: "level must be a single value" });
  assert.deepEqual(parseLogsQuery({ category: { name: "queue" } }), {
    ok: false,
    error: "category must be a single value",
  });
  assert.deepEqual(parseLogsQuery({ limit: ["1", "2"] }), { ok: false, error: "limit must be a single value" });
});
