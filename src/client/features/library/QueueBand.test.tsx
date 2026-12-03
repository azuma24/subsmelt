import test from "node:test";
import assert from "node:assert/strict";
import { renderPage, type QuerySeed } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import type { Job } from "../../types";
import { QueueBand } from "./QueueBand";

const connections = ["Spark", "Grace", "Anchor", "Serenity", "Spare"];

const translating = (count: number): Job[] =>
  Array.from({ length: count }, (_, i) =>
    makeJob({
      id: i + 1,
      status: "translating",
      srt_path: `/media/Serenity/Episode ${i + 1}.en.srt`,
      lang_code: "ja",
      total_cues: 100,
      completed_cues: 10 * (i + 1),
      started_at: `2026-12-01 10:00:0${i}`,
      connection: { id: `c${i}`, label: connections[i], host: "10.0.0.9", model: "deepseek" },
    }),
  );

const renderBand = (jobs: Job[], seed: QuerySeed = [], queueRunning = true) =>
  renderPage(
    <QueueBand
      jobs={jobs}
      batches={[]}
      queueRunning={queueRunning}
      waitingForGpu={false}
      onRunAll={() => {}}
      onStop={() => {}}
      busy={false}
    />,
    seed,
  );

test("the queue band gives each translating job its own line with its connection and progress", () => {
  const band = renderBand([...translating(2), makeJob({ id: 9, status: "pending" })]);
  assert.match(band.text, /^Queue running 1 more in queue ⏹ Stop/, "the state and controls stay on the first line");
  assert.match(band.text, /Episode 1\.en\.srt → ja Spark 10%/);
  assert.match(band.text, /Episode 2\.en\.srt → ja Grace 20%/);
  assert.equal(band.html.match(/<li\b/g)?.length, 2);
  const bars = [...band.html.matchAll(/<progress\b[^>]*>/g)].map((match) => match[0]);
  assert.equal(bars.length, 2);
  for (const [i, bar] of bars.entries()) {
    assert.match(bar, new RegExp(`value="${10 * (i + 1)}"`));
    const labelId = bar.match(/aria-labelledby="([^"]+)"/)?.[1];
    assert.ok(labelId && band.html.includes(`id="${labelId}"`), "each bar is labelled by its file");
  }
});

test("the band shows four translating jobs and links the rest to the Queue", () => {
  const band = renderBand(translating(5));
  assert.equal(band.html.match(/<li\b/g)?.length, 4);
  assert.ok(!band.text.includes("Episode 5.en.srt"), "the fifth job started last and is left out");
  assert.deepEqual(band.links, ["+1 more translating"]);
  assert.match(band.html, /href="\/\?status=queue"/);
});

test("a job still analysing shows an indeterminate bar", () => {
  const band = renderBand([makeJob({ id: 1, status: "translating", srt_path: "/media/A.en.srt", lang_code: "ja" })]);
  assert.match(band.text, /A\.en\.srt → ja Analysing context…/);
  assert.doesNotMatch(band.html.match(/<progress\b[^>]*>/)?.[0] ?? "", /value=/);
});

const scheduled = (autoTranslate: "0" | "1"): QuerySeed => [
  [
    ["watcher-status"],
    {
      enabled: true,
      running: true,
      fileEvents: "watching",
      pollIntervalMinutes: 30,
      nextScanAt: new Date(Date.now() + 12 * 60_000 + 5_000).toISOString(),
    },
  ],
  [["settings"], { auto_translate: autoTranslate }],
];

test("with nothing queued, the band still says what runs on its own and links to the settings that change it", () => {
  const band = renderBand([], scheduled("1"), false);
  assert.match(band.text, /^Queue idle Watching for new files · Next scan in 12m · auto-translate on/);
  assert.match(band.html, /href="\/settings\?section=sources"/);
});

test("the band says when scans only queue work because auto-translate is off", () => {
  assert.match(renderBand([], scheduled("0"), false).text, /auto-translate off/);
});

test("without monitoring or work the band stays hidden", () => {
  assert.doesNotMatch(renderBand([], [], false).html, /<section/);
});
