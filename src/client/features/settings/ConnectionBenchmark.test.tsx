import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import type { BenchmarkPreview, BenchmarkStep } from "../../../shared/benchmark";
import type { BenchmarkState } from "./benchmark-model";
import { BenchmarkView } from "./ConnectionBenchmark";

const noop = () => {};

const step = (concurrency: number, tokensPerSecond: number, extra: Partial<BenchmarkStep> = {}): BenchmarkStep => ({
  concurrency,
  status: "ok",
  wallMs: 2500,
  outputTokens: 300 * concurrency,
  tokensEstimated: false,
  tokensPerSecond,
  medianLatencyMs: 2500,
  failures: 0,
  ...extra,
});

const GRACE: BenchmarkPreview = {
  advertised: { limit: 32, source: "SGLang max_running_requests" },
  plan: [1, 2, 4, 8, 16, 32],
};

const view = (state: BenchmarkState, preview: BenchmarkPreview | null | undefined) =>
  renderPage(
    <BenchmarkView
      titleId="t"
      connectionLabel="Serenity"
      state={state}
      preview={preview}
      onStart={noop}
      onCancel={noop}
      onClose={noop}
      onRetry={noop}
      onUse={noop}
    />,
  );

test("before starting, the dialog says what it will send and the server's own limit", () => {
  const page = view({ phase: "ready" }, GRACE);
  assert.deepEqual(page.headings, ["Find maximum for Serenity"]);
  assert.match(page.text, /sends up to 32 short test translations at once to this server/);
  assert.match(page.text, /The server reports a limit of 32 \(SGLang max_running_requests\)\./);
  assert.deepEqual(page.buttons.slice(-2), ["Cancel", "Start"]);

  const unknown = view({ phase: "ready" }, { advertised: null, plan: [1, 2, 4, 8, 16, 32] });
  assert.match(unknown.text, /The server reports no limit, so the test stops at 32\./);
  assert.match(view({ phase: "ready" }, undefined).html, /<button[^>]*disabled=""[^>]*>Start<\/button>/);
});

test("while running, the current step is announced and each finished step is a row", () => {
  const page = view(
    {
      phase: "running",
      runId: "r",
      plan: GRACE.plan,
      steps: [step(1, 131), step(2, 225)],
      current: 4,
    },
    GRACE,
  );
  assert.match(page.html, /<p role="status"[^>]*>Testing 4 at once…<\/p>/);
  assert.match(page.html, /<progress[^>]*max="6"[^>]*value="2"/);
  assert.match(page.text, /1 131 2\.5 s OK/);
  assert.match(page.text, /2 225 2\.5 s OK/);
  assert.deepEqual(page.buttons.slice(-1), ["Cancel"]);
});

test("the result recommends a value with a primary Use button, and marks estimated tokens", () => {
  const steps = [step(4, 417), step(8, 843, { tokensEstimated: true }), step(16, 567, { status: "over-budget" })];
  const page = view(
    {
      phase: "done",
      plan: GRACE.plan,
      steps,
      result: { steps, stoppedBy: "over-budget", recommended: 8 },
    },
    GRACE,
  );
  assert.match(page.text, /Stopped: a step took longer than 8 seconds\./);
  assert.match(page.text, /Recommended: 8 at once, at ~843 tokens\/s, within 90% of the best step\./);
  assert.match(page.text, /Token counts marked ~ are estimated/);
  assert.match(page.text, /16 567 2\.5 s Too slow/);
  assert.deepEqual(page.buttons.slice(-2), ["Close", "Use 8"]);
});

test("a refused or failed run says why and offers another try", () => {
  const page = view(
    {
      phase: "error",
      plan: [],
      steps: [],
      message: "Anchor is translating a job on this server.",
    },
    GRACE,
  );
  assert.match(page.text, /The benchmark could not run: Anchor is translating a job on this server\./);
  assert.deepEqual(page.buttons.slice(-2), ["Close", "Try again"]);

  const cancelled = view({ phase: "cancelled", plan: GRACE.plan, steps: [step(1, 131)] }, GRACE);
  assert.match(cancelled.text, /Cancelled\. The requests in flight were stopped\./);
});
