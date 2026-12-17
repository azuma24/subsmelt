import test from "node:test";
import assert from "node:assert/strict";
import type { BenchmarkEvent, BenchmarkStep } from "../../../shared/benchmark";
import { type BenchmarkState, INITIAL_BENCHMARK, benchmarkProgress, benchmarkReducer } from "./benchmark-model";

const step = (concurrency: number): BenchmarkStep => ({
  concurrency,
  status: "ok",
  wallMs: 1000,
  outputTokens: 100 * concurrency,
  tokensEstimated: false,
  tokensPerSecond: 100 * concurrency,
  medianLatencyMs: 1000,
  failures: 0,
});

const play = (events: BenchmarkEvent[], from: BenchmarkState = INITIAL_BENCHMARK) =>
  events.reduce(
    (state, event) => benchmarkReducer(state, { type: "event", event }),
    benchmarkReducer(from, { type: "started", runId: "serenity", plan: [1, 2, 4] }),
  );

test("rows fill in as steps finish, and the bar counts them over the plan", () => {
  const state = play([
    { runId: "serenity", type: "start", plan: [1, 2, 4, 8], advertised: null },
    { runId: "serenity", type: "step-start", concurrency: 1, index: 0 },
    { runId: "serenity", type: "step", step: step(1) },
    { runId: "serenity", type: "step-start", concurrency: 2, index: 1 },
  ]);

  assert.equal(state.phase, "running");
  assert.equal(state.phase === "running" && state.current, 2);
  assert.deepEqual(benchmarkProgress(state), { value: 1, max: 4 });
});

test("the result ends the run; a run that ended early fills the bar", () => {
  const result = { steps: [step(1), step(2)], stoppedBy: "plateau" as const, recommended: 2 };
  const state = play([{ runId: "serenity", type: "done", result }]);

  assert.deepEqual(state, { phase: "done", plan: [1, 2, 4], steps: result.steps, result });
  assert.deepEqual(benchmarkProgress(state), { value: 3, max: 3 });
});

test("events from another run are ignored", () => {
  const state = play([{ runId: "anchor", type: "step", step: step(1) }]);
  assert.equal(state.phase === "running" && state.steps.length, 0);
});

test("cancelling stops following the run at once, keeping the finished rows", () => {
  const running = play([{ runId: "serenity", type: "step", step: step(1) }]);
  const cancelled = benchmarkReducer(running, { type: "cancelled" });
  assert.deepEqual(cancelled, { phase: "cancelled", plan: [1, 2, 4], steps: [step(1)] });

  const late = benchmarkReducer(cancelled, {
    type: "event",
    event: { runId: "serenity", type: "step", step: step(2) },
  });
  assert.equal(late, cancelled, "a step that lands after Cancel changes nothing");
});

test("a refused start and a server-side error both show the message", () => {
  const refused = benchmarkReducer(INITIAL_BENCHMARK, { type: "failed", message: "Anchor is translating a job" });
  assert.deepEqual(refused, { phase: "error", plan: [], steps: [], message: "Anchor is translating a job" });

  const failed = play([{ runId: "serenity", type: "error", message: "fetch failed" }]);
  assert.equal(failed.phase === "error" && failed.message, "fetch failed");
});
