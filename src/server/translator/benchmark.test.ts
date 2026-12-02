import test from "node:test";
import assert from "node:assert/strict";
import { benchmarkPlan, type RequestSample, runBenchmark } from "./benchmark.js";

/**
 * A server on a virtual clock. Every request of a step starts together and
 * takes `latencyAt(concurrency)` ms; `tokensAt` says how many tokens each one
 * streams back. The runner reads the same clock, so throughput is exact.
 */
function fakeServer(opts: {
  latencyAt: (concurrency: number) => number;
  tokensAt?: (concurrency: number) => number;
  failAt?: number;
  hangAt?: number;
}) {
  let clock = 0;
  let concurrency = 0;
  let maxInFlight = 0;
  let inFlight = 0;
  const aborted: number[] = [];
  return {
    now: () => clock,
    onStepStart: (n: number) => {
      concurrency = n;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    aborted,
    async send(signal: AbortSignal): Promise<RequestSample> {
      const start = clock;
      const n = concurrency;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (n === opts.hangAt) {
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          aborted.push(n);
          return { outputTokens: 7, estimated: true, latencyMs: 0, finished: false };
        }
        await Promise.resolve();
        if (n === opts.failAt) throw new Error("HTTP 503 from the server");
        const latency = opts.latencyAt(n);
        clock = Math.max(clock, start + latency);
        return { outputTokens: opts.tokensAt?.(n) ?? 100, estimated: false, latencyMs: latency, finished: true };
      } finally {
        inFlight--;
      }
    },
  };
}

test("the plan doubles from 1 and stops at the server's advertised limit, or 32", () => {
  assert.deepEqual(benchmarkPlan(null), [1, 2, 4, 8, 16, 32]);
  assert.deepEqual(benchmarkPlan(16), [1, 2, 4, 8, 16]);
  assert.deepEqual(benchmarkPlan(12), [1, 2, 4, 8, 12], "a limit between steps is the last step");
  assert.deepEqual(benchmarkPlan(1), [1]);
  assert.deepEqual(benchmarkPlan(512), [1, 2, 4, 8, 16, 32]);
});

test("a server whose throughput plateaus stops the run there and is recommended at its knee", async () => {
  // Four requests fit in one batch; beyond that each request waits its turn.
  const server = fakeServer({ latencyAt: (n) => 400 * Math.max(1, n / 4) });
  const result = await runBenchmark({ plan: benchmarkPlan(null), ...server });

  assert.deepEqual(
    result.steps.map((s) => [s.concurrency, s.status, Math.round(s.tokensPerSecond), s.medianLatencyMs]),
    [
      [1, "ok", 250, 400],
      [2, "ok", 500, 400],
      [4, "ok", 1000, 400],
      [8, "ok", 1000, 800],
    ],
  );
  assert.equal(result.stoppedBy, "plateau");
  assert.equal(result.recommended, 4);
  assert.equal(server.maxInFlight, 8, "each step sends exactly its concurrency at once");
});

test("the recommendation is the lowest step within 90% of the best throughput", async () => {
  // 16 is the best at 1600 tokens/s; 8 reaches 1500, within 90% of it.
  const tokens: Record<number, number> = { 1: 100, 2: 100, 4: 100, 8: 75, 16: 40, 32: 10 };
  const server = fakeServer({ latencyAt: () => 400, tokensAt: (n) => tokens[n] });
  const result = await runBenchmark({ plan: benchmarkPlan(null), ...server });

  assert.deepEqual(
    result.steps.map((s) => Math.round(s.tokensPerSecond)),
    [250, 500, 1000, 1500, 1600],
  );
  assert.equal(result.stoppedBy, "plateau");
  assert.equal(result.recommended, 8);
});

test("a failed request stops the run, and the failed step is not recommended", async () => {
  const server = fakeServer({ latencyAt: () => 400, failAt: 8 });
  const result = await runBenchmark({ plan: benchmarkPlan(null), ...server });

  assert.deepEqual(
    result.steps.map((s) => [s.concurrency, s.status, s.failures]),
    [
      [1, "ok", 0],
      [2, "ok", 0],
      [4, "ok", 0],
      [8, "failed", 8],
    ],
  );
  assert.match(result.steps[3].error ?? "", /HTTP 503/);
  assert.equal(result.stoppedBy, "failure");
  assert.equal(result.recommended, 4);
});

test("a median latency more than three times the step before stops the run", async () => {
  // Throughput still rises at 4, but each request now takes 4x as long.
  const server = fakeServer({ latencyAt: (n) => (n < 4 ? 400 : 1600), tokensAt: (n) => (n < 4 ? 100 : 500) });
  const result = await runBenchmark({ plan: benchmarkPlan(null), ...server });

  assert.deepEqual(
    result.steps.map((s) => s.concurrency),
    [1, 2, 4],
  );
  assert.equal(result.stoppedBy, "latency");
  assert.equal(result.recommended, 4);
});

test("a step that runs past its budget is aborted and ends the run", async () => {
  const server = fakeServer({ latencyAt: () => 400, hangAt: 4 });
  const result = await runBenchmark({ plan: benchmarkPlan(null), ...server, stepBudgetMs: 30 });

  assert.equal(result.stoppedBy, "over-budget");
  assert.deepEqual(server.aborted, [4, 4, 4, 4], "every request of the step was aborted");
  assert.deepEqual(
    result.steps.map((s) => [s.concurrency, s.status]),
    [
      [1, "ok"],
      [2, "ok"],
      [4, "over-budget"],
    ],
  );
  assert.equal(result.steps[2].outputTokens, 28, "tokens streamed before the abort still count");
  assert.equal(result.recommended, 2, "an over-budget step is never recommended");
});

test("no step starts when the whole run's budget cannot fit it", async () => {
  const server = fakeServer({ latencyAt: () => 5_000 });
  const result = await runBenchmark({ plan: benchmarkPlan(null), ...server, stepBudgetMs: 8_000, runBudgetMs: 12_000 });

  assert.deepEqual(
    result.steps.map((s) => s.concurrency),
    [1],
  );
  assert.equal(result.stoppedBy, "time-budget");
  assert.equal(result.recommended, 1);
});

test("cancelling aborts the requests in flight and reports no recommendation from the cut step", async () => {
  const server = fakeServer({ latencyAt: () => 400, hangAt: 4 });
  const cancel = new AbortController();
  const result = await runBenchmark({
    plan: benchmarkPlan(null),
    ...server,
    signal: cancel.signal,
    onStepStart: (n) => {
      server.onStepStart(n);
      if (n === 4) setTimeout(() => cancel.abort(), 5);
    },
  });

  assert.equal(result.stoppedBy, "cancelled");
  assert.deepEqual(server.aborted, [4, 4, 4, 4]);
  assert.deepEqual(
    result.steps.map((s) => s.concurrency),
    [1, 2],
  );
});

test("the run stops before a step once the connection is busy translating", async () => {
  const server = fakeServer({ latencyAt: () => 400 });
  let steps = 0;
  const result = await runBenchmark({
    plan: benchmarkPlan(null),
    ...server,
    isBusy: () => steps >= 2,
    onStep: () => {
      steps++;
    },
  });

  assert.equal(result.stoppedBy, "busy");
  assert.equal(result.steps.length, 2);
});

test("a first step that fails leaves nothing to recommend", async () => {
  const server = fakeServer({ latencyAt: () => 400, failAt: 1 });
  const result = await runBenchmark({ plan: benchmarkPlan(null), ...server });

  assert.equal(result.stoppedBy, "failure");
  assert.equal(result.recommended, null);
});
