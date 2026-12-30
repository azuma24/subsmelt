import test from "node:test";
import assert from "node:assert/strict";
import { renderPage, SeededError } from "../../test-render";
import type { LogEntry } from "../../types";
import { logClockTime } from "./log-time";
import { LogsPage } from "./LogsPage";

const entry: LogEntry = {
  id: 1,
  timestamp: new Date(Date.now() - 2 * 60_000).toISOString(),
  level: "warn",
  category: "queue",
  message: "Queue stalled for 40s",
  job_id: null,
  meta: null,
};

test("each log row shows its clock time in a time element, and its relative time from sm up", () => {
  const page = renderPage(<LogsPage />, [[["logs", "", "", null, null, null, null], [entry]]]);

  // HTML attribute names are case-insensitive; React writes this one as dateTime.
  assert.ok(page.html.toLowerCase().includes(`<time datetime="${entry.timestamp.toLowerCase()}"`));
  assert.ok(page.text.includes(`${logClockTime(entry.timestamp, "en")} 2m ago WARN queue Queue stalled for 40s`));
  assert.match(page.html, /class="hidden [^"]*sm:inline">2m ago</);
  assert.ok(page.text.includes("Overview"));
});

const unfilteredLogsKey = ["logs", "", "", null, null, null, null];

test("ScribeCrate exposes only the app log", () => {
  const page = renderPage(<LogsPage />, [
    [["settings"], { transcription_provider: "scribecrate" }],
    [unfilteredLogsKey, [entry]],
  ]);
  assert.doesNotMatch(page.text, /Whisper backend/);
  assert.match(page.text, /Queue stalled/);
});

test("an empty log says so and counts zero entries", () => {
  const page = renderPage(<LogsPage />, [[unfilteredLogsKey, []]]);

  assert.match(page.text, /No log entries yet\./);
  assert.match(page.text, /\b0 entries\b/);
});

test("while the log loads, the page claims neither an empty log nor a count", () => {
  const page = renderPage(<LogsPage />);

  assert.doesNotMatch(page.text, /No log entries yet\./);
  assert.doesNotMatch(page.text, /\b0 entries\b/);
});

test("when the log fails to load, the page says so and offers Retry instead of an empty log", () => {
  const page = renderPage(<LogsPage />, [[unfilteredLogsKey, new SeededError("Request failed with status 500")]]);

  assert.match(page.text, /Could not load log entries: Request failed with status 500/);
  assert.ok(page.buttons.includes("Retry"));
  assert.doesNotMatch(page.text, /No log entries yet\./);
  assert.doesNotMatch(page.text, /\b0 entries\b/);
});

test("while the log loads, the list is marked busy and says it is loading", () => {
  const page = renderPage(<LogsPage />);

  assert.match(page.html, /role="group" aria-label="Logs" aria-busy="true"/);
  assert.match(page.html, /<span role="status"[^>]*>Loading…<\/span>/);
});

test("when a refresh fails over loaded entries, the list stays and the page says it could not refresh", () => {
  const page = renderPage(<LogsPage />, [
    [unfilteredLogsKey, new SeededError("Request failed with status 500", [entry])],
  ]);

  assert.match(page.text, /Could not refresh log entries: Request failed with status 500/);
  assert.doesNotMatch(page.text, /Could not load log entries/);
  assert.ok(page.buttons.includes("Retry"));
  assert.ok(page.text.includes("Queue stalled for 40s"));
});
