import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { makeJob } from "../test-fixtures";
import {
  getSSEInvalidationKeys,
  SSE_EVENT_NAMES,
  parseSSEData,
  createDebouncedInvalidator,
  createSseInvalidator,
  withExtraction,
  withJobEvent,
  withLiveSegment,
  withVideoProgress,
  type JobsResponse,
} from "./index.js";
import type { Job, YoutubeVideo } from "../types.js";

test("live speech patches only the matching active run, never a past run at the same path", () => {
  const item = { kind: "file", input: "/media/demo.mp4", progress: 45, batchId: "a", createdAt: "now" } as const;
  const running = { ...item, id: "current", status: "running" } as const;
  const finished = { ...item, id: "old", status: "cancelled" } as const;
  const old = { items: [running, finished] };
  const segment = { start: 20, end: 22, text: "First line" };
  const next = withLiveSegment(old, { id: "current", segment });
  assert.deepEqual(next?.items, [{ ...running, liveSegment: segment }, finished]);
  assert.equal(withLiveSegment(next, { id: "old", segment }), next);
  assert.equal(withLiveSegment(next, { id: "current", segment: { ...segment, text: null } }), next);
  assert.equal(withLiveSegment(undefined, { id: "current", segment }), undefined);
  assert.deepEqual(getSSEInvalidationKeys("transcription:progress"), []);
});

test("parseSSEData returns parsed object payloads and ignores invalid JSON", () => {
  assert.deepEqual(parseSSEData('{"jobId":123,"status":"done"}'), { jobId: 123, status: "done" });
  assert.deepEqual(parseSSEData("[]"), {});
  assert.deepEqual(parseSSEData("not-json"), {});
});

test("SSE invalidation keys are targeted by event type", () => {
  assert.ok(SSE_EVENT_NAMES.includes("transcription:work"));
  assert.deepEqual(getSSEInvalidationKeys("transcription:work", { status: "running" }), [
    ["transcription-work"],
    ["transcription-history"],
  ]);
  // A finished transcript refreshes the Library, so the file no longer shows as missing subtitles.
  assert.deepEqual(getSSEInvalidationKeys("transcription:work", { status: "succeeded" }), [
    ["transcription-work"],
    ["transcription-history"],
    ["library"],
  ]);
  // Progress, connection and analysis events patch the cached jobs list instead of refetching it.
  assert.deepEqual(getSSEInvalidationKeys("job:progress"), [["queue-status"]]);
  assert.deepEqual(getSSEInvalidationKeys("job:analysis"), []);
  assert.deepEqual(getSSEInvalidationKeys("job:start"), [
    ["jobs"],
    ["queue-status"],
    ["llm-status"],
    ["youtube", "pipeline"],
  ]);
  assert.deepEqual(getSSEInvalidationKeys("job:done"), [
    ["jobs"],
    ["queue-status"],
    ["logs"],
    ["transcription-history"],
    ["llm-status"],
    ["youtube", "pipeline"],
    ["usage"],
  ]);
  assert.deepEqual(getSSEInvalidationKeys("job:connection"), [["queue-status"], ["llm-status"]]);
  assert.ok(SSE_EVENT_NAMES.includes("queue:waiting"));
  assert.deepEqual(getSSEInvalidationKeys("queue:waiting"), [["queue-status"]]);
  assert.deepEqual(getSSEInvalidationKeys("queue:finished"), [
    ["jobs"],
    ["queue-status"],
    ["logs"],
    ["transcription-history"],
    ["library"],
    ["llm-status"],
    ["youtube", "pipeline"],
    ["usage"],
  ]);
  assert.ok(SSE_EVENT_NAMES.includes("queue:failed"));
  assert.deepEqual(getSSEInvalidationKeys("queue:failed"), getSSEInvalidationKeys("queue:finished"));
  assert.ok(SSE_EVENT_NAMES.includes("watcher:status"));
  assert.deepEqual(getSSEInvalidationKeys("watcher:status"), [["watcher-status"], ["settings"]]);
  assert.deepEqual(getSSEInvalidationKeys("scan:complete"), [
    ["jobs"],
    ["queue-status"],
    ["logs"],
    ["settings"],
    ["transcription-history"],
    ["library"],
  ]);
  assert.deepEqual(getSSEInvalidationKeys("youtube:playlist"), [["youtube"]]);
  assert.deepEqual(getSSEInvalidationKeys("youtube:video"), [
    ["youtube", "playlists"],
    ["youtube", "videos"],
    ["youtube", "pipeline"],
  ]);
  assert.deepEqual(getSSEInvalidationKeys("youtube:cooldown"), [
    ["youtube", "status"],
    ["youtube", "pipeline"],
  ]);
});

test("quality counts made in the background refresh the jobs list alone", () => {
  assert.ok(SSE_EVENT_NAMES.includes("quality:counted"));
  assert.deepEqual(getSSEInvalidationKeys("quality:counted", { counted: 3 }), [["jobs"]]);
});

test("a YouTube note export refreshes Notes lists and the exported video's detail", () => {
  assert.ok(SSE_EVENT_NAMES.includes("youtube:note"));
  assert.deepEqual(getSSEInvalidationKeys("youtube:note", { videoId: "qD0_yWgifDM" }), [
    ["youtube", "notes"],
    ["youtube", "note", "qD0_yWgifDM"],
  ]);
});

test("a youtube:video progress tick patches only the matching cached row", () => {
  const row = (video_id: string, status: YoutubeVideo["status"]) => ({ video_id, status }) as YoutubeVideo;
  const patched = withVideoProgress(
    { videos: [row("qD0_yWgifDM", "queued"), row("uXspbC2srEQ", "queued")] },
    "qD0_yWgifDM",
    "downloading",
    42,
  );
  assert.deepEqual(
    patched?.videos.map((v) => [v.video_id, v.status, v.pct]),
    [
      ["qD0_yWgifDM", "downloading", 42],
      ["uXspbC2srEQ", "queued", undefined],
    ],
  );
  const whisper = withVideoProgress(
    { videos: [row("qD0_yWgifDM", "transcribing")] },
    "qD0_yWgifDM",
    "transcribing",
    30,
  );
  assert.deepEqual(
    whisper?.videos.map((v) => [v.status, v.pct]),
    [["transcribing", 30]],
  );
  assert.equal(withVideoProgress(undefined, "qD0_yWgifDM", "downloading", 42), undefined);
});

test("createDebouncedInvalidator batches duplicate keys until flushed", () => {
  const invalidated: ReadonlyArray<unknown>[] = [];
  const invalidator = createDebouncedInvalidator((queryKey) => invalidated.push(queryKey), 250);

  invalidator.schedule([["jobs"], ["queue-status"]]);
  invalidator.schedule([["jobs"], ["logs"]]);

  assert.deepEqual(invalidated, []);
  invalidator.flush();
  assert.deepEqual(invalidated, [["jobs"], ["queue-status"], ["logs"]]);
});

const job = (id: number, status: string): Job =>
  ({ id, status, completed_cues: 0, total_cues: 0, error: null, connection: null }) as Job;
const jobs = (...rows: Job[]): JobsResponse => ({
  jobs: rows,
  queueRunning: true,
  currentJobId: null,
  batches: [],
  extraction: null,
});

test("job events patch only their job in the cached list", () => {
  const list = jobs(job(1, "translating"), job(2, "pending"));
  const progressed = withJobEvent(list, "job:progress", { jobId: 1, completed: 40, total: 120, pct: 33 });
  assert.deepEqual(
    progressed?.jobs.map((j) => [j.id, j.completed_cues, j.total_cues]),
    [
      [1, 40, 120],
      [2, 0, 0],
    ],
  );

  const connection = { id: "gpu", label: "Desk", host: "http://gpu/v1", model: "qwen" };
  assert.deepEqual(withJobEvent(list, "job:connection", { jobId: 1, ...connection })?.jobs[0].connection, connection);
  assert.equal(
    withJobEvent(list, "job:analysis", { jobId: 1, analysis: "Names: Ana" })?.jobs[0].analysis_context,
    "Names: Ana",
  );
  assert.equal(withJobEvent(list, "job:start", { jobId: 2 })?.jobs[1].status, "translating");
  assert.equal(withJobEvent(list, "job:done", { jobId: 1, durationSeconds: 12 })?.jobs[0].status, "done");
  const failed = withJobEvent(list, "job:error", { jobId: 1, error: "timeout" })?.jobs[0];
  assert.deepEqual([failed?.status, failed?.error], ["error", "timeout"]);
  assert.equal(withJobEvent(list, "job:stopped", { jobId: 1 })?.jobs[0].status, "pending");

  // An event without a job id, or for a job the list does not have, changes nothing.
  assert.equal(withJobEvent(list, "job:progress", {}), list);
  assert.equal(withJobEvent(list, "job:done", { jobId: 99 }), list);
  assert.equal(withJobEvent(undefined, "job:done", { jobId: 1 }), undefined);
});

test("the jobs list refetches at most once per jobs window; other queries keep the short delay", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const invalidated: unknown[] = [];
    const invalidator = createSseInvalidator((key) => invalidated.push(key), { delayMs: 300, jobsDelayMs: 2000 });
    invalidator.schedule([["jobs"], ["queue-status"]]);
    mock.timers.tick(300);
    assert.deepEqual(invalidated, [["queue-status"]]);
    // A burst of status events inside the window joins the one refetch.
    invalidator.schedule([["jobs"], ["logs"]]);
    invalidator.schedule([["jobs"]]);
    mock.timers.tick(1700);
    assert.deepEqual(invalidated, [["queue-status"], ["logs"], ["jobs"]]);
    invalidator.schedule([["jobs"]]);
    invalidator.cancel();
    mock.timers.tick(5000);
    assert.equal(invalidated.length, 3);
  } finally {
    mock.timers.reset();
  }
});

test("phase transitions refresh just the affected preview without refetching the jobs list", () => {
  for (const phase of ["job:analyzing", "job:reviewing"] as const) {
    assert.deepEqual(getSSEInvalidationKeys(phase, { jobId: 7, since: 1234 }), [["job-preview", 7]]);
    assert.deepEqual(getSSEInvalidationKeys(phase, { jobId: 7, since: null }), [["job-preview", 7]]);
  }
});

test("the analysis phase patches the job without refetching the list", () => {
  const list = {
    jobs: [makeJob({ id: 1, status: "translating" })],
    queueRunning: true,
    currentJobId: 1,
    batches: [],
    extraction: null,
  };
  assert.deepEqual(getSSEInvalidationKeys("job:analyzing"), []);
  assert.equal(withJobEvent(list, "job:analyzing", { jobId: 1, since: 1234 })?.jobs[0].analyzing_since, 1234);
  const started = withJobEvent(list, "job:analyzing", { jobId: 1, since: 1234 });
  assert.equal(
    started && withJobEvent(started, "job:analyzing", { jobId: 1, since: null })?.jobs[0].analyzing_since,
    null,
  );
});

test("a job starting again clears a leftover analysis timer", () => {
  const list = {
    jobs: [makeJob({ id: 1, analyzing_since: 1234 })],
    queueRunning: true,
    currentJobId: 1,
    batches: [],
    extraction: null,
  };
  assert.equal(withJobEvent(list, "job:start", { jobId: 1 })?.jobs[0].analyzing_since, null);
});

test("a review asked for by hand moves on without the job leaving done", () => {
  const list = {
    jobs: [makeJob({ id: 1, status: "done", requested_review: "flag", review_state: "queued" })],
    queueRunning: true,
    currentJobId: null,
    batches: [],
    extraction: null,
  };
  const running = withJobEvent(list, "job:review", { jobId: 1, state: "running" });
  assert.deepEqual([running?.jobs[0].status, running?.jobs[0].review_state], ["done", "running"]);
  const over = withJobEvent(running, "job:review", { jobId: 1, state: null, result: "reviewed" })?.jobs[0];
  assert.deepEqual([over?.status, over?.review_state, over?.requested_review], ["done", null, null]);
  assert.ok(
    getSSEInvalidationKeys("job:review", { jobId: 1, state: null }).some((key) => key[0] === "job-preview"),
    "the preview reads the review again",
  );
});

test("extraction events move the queue band, and only the last one loads the library again", () => {
  const list = { jobs: [], queueRunning: false, currentJobId: null, batches: [], extraction: null };
  const status = { total: 3, done: 1, failed: 0, running: ["Serenity 02.mkv"] };
  assert.deepEqual(withExtraction(list, status)?.extraction, status);
  assert.equal(withExtraction({ ...list, extraction: status }, {})?.extraction, null);
  assert.deepEqual(getSSEInvalidationKeys("extraction:update", status), [["embedded-subtitles"]]);
  assert.ok(getSSEInvalidationKeys("extraction:update", {}).some(([key]) => key === "library"));
});
