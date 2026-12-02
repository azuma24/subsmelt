import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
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
