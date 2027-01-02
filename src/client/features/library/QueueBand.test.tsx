import test from "node:test";
import assert from "node:assert/strict";
import { renderPage, type QuerySeed } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import type { Job } from "../../types";
import { QueueBand } from "./QueueBand";
import type { DependencyWaitStatus } from "../../../shared/dependency-wait";

const whisperAway = (noticeAt: number | null = null): DependencyWaitStatus => ({
  dependency: "whisper",
  engines: ["transcription", "youtube"],
  since: Date.UTC(2026, 11, 8, 14, 2),
  nextTryAt: Date.UTC(2026, 11, 8, 14, 12),
  cause: "tls",
  lastError: "certificate has expired",
  noticeAt,
});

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

const renderBand = (
  jobs: Job[],
  seed: QuerySeed = [],
  queueRunning = true,
  runOnly: number[] | null = null,
  dependencyWaits: DependencyWaitStatus[] = [],
) =>
  renderPage(
    <QueueBand
      jobs={jobs}
      batches={[]}
      queueRunning={queueRunning}
      runOnly={runOnly}
      waitingFor={null}
      dependencyWaits={dependencyWaits}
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

test("while a run takes only chosen jobs, the band counts them and offers Run All for the jobs it leaves waiting", () => {
  const waiting = (id: number) => makeJob({ id, status: "pending" });
  const jobs = [...translating(1), waiting(7), waiting(8), waiting(9), waiting(10)];

  const limited = renderBand(jobs, [], true, [1, 7]);
  assert.match(
    limited.text,
    /^Queue running 2 chosen translations in this run · 3 more wait for Run All ▶ Run All ⏹ Stop/,
  );

  const allChosen = renderBand(jobs, [], true, [1, 7, 8, 9, 10]);
  assert.match(allChosen.text, /^Queue running 5 chosen translations in this run ⏹ Stop/);
  assert.ok(!allChosen.buttons.includes("▶ Run All"), "with nothing left waiting there is nothing for Run All to add");

  assert.match(renderBand(jobs).text, /^Queue running 4 more in queue ⏹ Stop/, "a run of every job keeps its count");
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

test("a job whose review runs says so instead of sitting at 100%", () => {
  const job = makeJob({
    id: 1,
    status: "translating",
    srt_path: "/media/A.en.srt",
    lang_code: "zh-TW",
    total_cues: 300,
    completed_cues: 300,
    reviewing_since: Date.now(),
  });
  const band = renderBand([job]);
  assert.match(band.text, /A\.en\.srt → zh-TW Reviewing translation…/);
  assert.doesNotMatch(band.text, /100%/);
  assert.doesNotMatch(band.html.match(/<progress\b[^>]*>/)?.[0] ?? "", /value=/);
});

const scheduled: QuerySeed = [
  [
    ["watcher-status"],
    {
      running: true,
      pollIntervalMinutes: 30,
      nextScanAt: new Date(Date.now() + 12 * 60_000 + 5_000).toISOString(),
    },
  ],
];

test("with nothing queued, the band still says what runs on its own and links to the settings that change it", () => {
  const band = renderBand([], scheduled, false);
  assert.match(band.text, /^Queue idle Next scan in 12m · auto-translate on/);
  assert.match(band.html, /href="\/settings\?section=sources"/);
});

test("without monitoring or work the band stays hidden", () => {
  assert.doesNotMatch(renderBand([], [], false).html, /<section/);
});

test("while work waits for the Whisper backend and the queue is idle, the band says so with the cause and last error", () => {
  const band = renderBand([], [], false, null, [whisperAway()]);
  assert.match(band.text, /^Waiting for Whisper backend/);
  assert.doesNotMatch(band.text, /Queue idle/);
  assert.match(
    band.text,
    /The secure connection failed: check the certificate and http or https · since .+ · next try /,
  );
  assert.match(band.text, /certificate has expired/);
  assert.doesNotMatch(band.html, /role="alert"/, "no notice before the cause has lasted 30 minutes");
});

test("an outage that has lasted 30 minutes shows one notice that points to Settings", () => {
  const band = renderBand([], [], false, null, [whisperAway(Date.UTC(2026, 11, 8, 14, 40))]);
  assert.equal(band.html.match(/role="alert"/g)?.length, 1);
  assert.match(band.text, /The Whisper backend has been away for more than 30 minutes/);
  assert.ok(band.links.includes("Open Settings"));
});

test("a running queue keeps its label while transcription waits on a line of its own", () => {
  const band = renderBand(translating(1), [], true, null, [whisperAway()]);
  assert.match(band.text, /^Queue running/);
  assert.match(band.text, /Waiting for Whisper backend/);
});

test("Convert batches waiting for an LLM connection show in the band, with the way to cancel them", () => {
  const llmAway: DependencyWaitStatus = {
    dependency: "llm",
    engines: ["convert"],
    since: Date.UTC(2026, 11, 8, 14, 2),
    nextTryAt: Date.UTC(2026, 11, 8, 14, 12),
    cause: "proxy",
    lastError: "HTTP 502 from a proxy",
    noticeAt: null,
  };
  const band = renderBand([], [], false, null, [llmAway]);
  assert.match(band.text, /^Waiting for an LLM connection/);
  assert.match(band.text, /Convert batches wait for it too\. You can cancel them on the Convert page\./);
  assert.ok(band.links.includes("Open Convert"));
  assert.doesNotMatch(renderBand([], [], false, null, [whisperAway()]).text, /Convert batches/);
});

test("a review asked for by hand is named as a review of the finished file, and never as a waiting translation", () => {
  const reviewing = makeJob({
    id: 4,
    status: "done",
    requested_review: "flag",
    review_state: "running",
    srt_path: "/media/Serenity/Episode 4.en.srt",
    output_path: "/media/Serenity/Episode 4.ja.srt",
    lang_code: "ja",
    total_cues: 100,
    completed_cues: 100,
    reviewing_since: Date.UTC(2026, 11, 8, 14, 2),
  });
  const waiting = makeJob({ id: 5, status: "done", requested_review: "flag", review_state: "queued" });
  const band = renderBand([reviewing, waiting], [], true, [4, 5]);
  assert.match(band.text, /^Queue running 1 waiting for review ⏹ Stop/);
  assert.match(band.text, /Episode 4\.ja\.srt Reviewing translation…/);
  assert.doesNotMatch(band.text, /chosen translation|more in queue|100%/);
});

test("a review that waits while the queue is idle shows the band, with Run all to start it", () => {
  const waiting = makeJob({ id: 5, status: "done", requested_review: "flag", review_state: "queued" });
  const band = renderBand([waiting], [], false);
  assert.match(band.text, /1 waiting for review/);
  assert.doesNotMatch(band.html, /aria-disabled="true"[^>]*>[^<]*Run all/);
});

test("extraction keeps the band up by itself, with its progress and one way to stop it", () => {
  const page = renderPage(
    <QueueBand
      jobs={[]}
      batches={[]}
      extraction={{ total: 340, done: 11, failed: 1, running: ["Serenity 01.mkv", "Serenity 02.mkv"] }}
      queueRunning={false}
      runOnly={null}
      waitingFor={null}
      dependencyWaits={[]}
      onRunAll={() => {}}
      onStop={() => {}}
      busy={false}
    />,
  );
  assert.match(page.text, /Extracting 12 of 340 videos · 1 failed Serenity 01\.mkv, Serenity 02\.mkv/);
  assert.match(page.html, /<progress[^>]*max="340"[^>]*value="12"/);
  assert.deepEqual(page.buttons, ["Cancel extraction"]);
});
