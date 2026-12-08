import test from "node:test";
import assert from "node:assert/strict";
import { renderPage, SeededError } from "../../test-render";
import type { LogSummary } from "../../types";
import { ActiveLogFilters } from "./ActiveLogFilters";
import { EMPTY_LOG_FILTER } from "./log-charts";
import { LogOverview } from "./LogOverview";

const zero = { error: 0, warn: 0, info: 0, total: 0 };
const summary: LogSummary = {
  range: "24h",
  from: "2026-12-01T11:00:00.000Z",
  to: "2026-12-02T11:00:00.000Z",
  bucket: "hour",
  totals: { error: 3, warn: 2, info: 5, total: 10 },
  previous: { error: 1, warn: 2, info: 9, total: 12 },
  buckets: [
    { start: "2026-12-02T09:00:00.000Z", end: "2026-12-02T10:00:00.000Z", ...zero },
    { start: "2026-12-02T10:00:00.000Z", end: "2026-12-02T11:00:00.000Z", error: 3, warn: 2, info: 5, total: 10 },
  ],
  categories: [
    { category: "scan", error: 0, warn: 2, info: 4, total: 6 },
    { category: "translate", error: 3, warn: 0, info: 1, total: 4 },
  ],
  problems: [
    {
      level: "error",
      pattern: "Translation failed for <path>: #",
      sample: "Translation failed for /media/Anchor/S01E03.srt: 503",
      category: "translate",
      count: 3,
      lastSeen: "2026-12-02T10:05:00.000Z",
    },
  ],
};

const render = (data?: unknown) =>
  renderPage(
    <LogOverview filter={EMPTY_LOG_FILTER} onPick={() => {}} />,
    data === undefined ? [] : [[["logs", "summary", "24h"], data]],
  );

test("while the summary loads, a skeleton holds the charts' place", () => {
  const page = render();

  assert.match(page.html, /aria-hidden="true"[^>]*>.*animate-pulse/s);
  assert.ok(!page.text.includes("Entries per hour"));
  assert.match(page.html, /aria-pressed="true"[^>]*>24h<\/button>/);
});

test("a range with no logs says so instead of drawing empty charts", () => {
  const page = render({ ...summary, totals: zero, buckets: summary.buckets.map((b) => ({ ...b, ...zero })) });

  assert.ok(page.text.includes("No logs in this range"));
  assert.ok(!page.text.includes("Entries per hour"));
});

test("a failed load explains itself and offers a retry", () => {
  const page = render(new SeededError("server unreachable"));

  assert.ok(page.text.includes("Could not load the log overview: server unreachable"));
  assert.ok(page.buttons.includes("Retry"));
});

test("the stats compare against the previous period, and every chart has a text alternative", () => {
  const page = render(summary);

  for (const text of [
    "Errors 3 +200% vs before",
    "Warnings 2 Same as before",
    "All entries 10 −17% vs before",
    "Entries per hour",
    "By category",
    "Top recurring problems",
    "Translation failed for /media/Anchor/S01E03.srt: 503",
    "×3",
  ]) {
    assert.ok(page.text.includes(text), `missing "${text}"`);
  }
  assert.match(
    page.html,
    /role="img" aria-label="Entries from [^"]+: 3 errors and 2 warnings\. Busiest: [^"]+, with 10 entries\."/,
  );
  assert.ok(page.buttons.includes("Show table"));
  assert.ok(page.text.includes("Translate 4 · 75% errors 3 errors, 0 warnings, 1 info"));
  assert.ok(
    page.html.indexOf(">Translate<") > page.html.indexOf(">Scan<"),
    "categories keep the server's busiest-first order",
  );
});

test("chart filters show as chips that each remove one filter", () => {
  const page = renderPage(
    <ActiveLogFilters
      filter={{
        ...EMPTY_LOG_FILTER,
        category: "translate",
        problem: { pattern: "Queue stalled for #s", sample: "Queue stalled for 40s" },
      }}
      onChange={() => {}}
    />,
  );

  assert.match(page.html, /aria-label="Remove filter Category: Translate"/);
  assert.match(page.html, /aria-label="Remove filter Message: Queue stalled for 40s"/);
  assert.doesNotMatch(
    renderPage(<ActiveLogFilters filter={EMPTY_LOG_FILTER} onChange={() => {}} />).html,
    /Remove filter/,
  );
});
