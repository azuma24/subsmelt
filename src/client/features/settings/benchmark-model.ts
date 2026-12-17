import type { BenchmarkEvent, BenchmarkResult, BenchmarkStep } from "../../../shared/benchmark";

/** The benchmark dialog, from opening it to its result. */
export type BenchmarkState =
  | { phase: "ready" }
  | { phase: "running"; runId: string; plan: number[]; steps: BenchmarkStep[]; current: number | null }
  | { phase: "done"; plan: number[]; steps: BenchmarkStep[]; result: BenchmarkResult }
  | { phase: "cancelled"; plan: number[]; steps: BenchmarkStep[] }
  | { phase: "error"; plan: number[]; steps: BenchmarkStep[]; message: string };

export type BenchmarkAction =
  /** Sent before the request that starts the run, so no event of the run can arrive first. */
  | { type: "started"; runId: string; plan: number[] }
  | { type: "event"; event: BenchmarkEvent }
  | { type: "cancelled" }
  | { type: "failed"; message: string }
  | { type: "reset" };

export const INITIAL_BENCHMARK: BenchmarkState = { phase: "ready" };

const progressOf = (state: BenchmarkState) =>
  state.phase === "ready" ? { plan: [], steps: [] } : { plan: state.plan, steps: state.steps };

export function benchmarkReducer(state: BenchmarkState, action: BenchmarkAction): BenchmarkState {
  switch (action.type) {
    case "reset":
      return INITIAL_BENCHMARK;
    case "started":
      return { phase: "running", runId: action.runId, plan: action.plan, steps: [], current: null };
    case "cancelled":
      return state.phase === "running" ? { phase: "cancelled", ...progressOf(state) } : state;
    case "failed":
      return { phase: "error", ...progressOf(state), message: action.message };
    case "event": {
      const { event } = action;
      // Events of a run this dialog did not start, or has stopped following, change nothing.
      if (state.phase !== "running" || event.runId !== state.runId) return state;
      switch (event.type) {
        case "start":
          return { ...state, plan: event.plan };
        case "step-start":
          return { ...state, current: event.concurrency };
        case "step":
          return { ...state, steps: [...state.steps, event.step], current: null };
        case "done":
          return event.result.stoppedBy === "cancelled"
            ? { phase: "cancelled", plan: state.plan, steps: event.result.steps }
            : { phase: "done", plan: state.plan, steps: event.result.steps, result: event.result };
        case "error":
          return { phase: "error", plan: state.plan, steps: state.steps, message: event.message };
      }
    }
  }
}

/** Steps finished out of steps planned; a run that ended early fills the bar. */
export function benchmarkProgress(state: BenchmarkState): { value: number; max: number } {
  const { plan, steps } = progressOf(state);
  const max = Math.max(plan.length, 1);
  return {
    value: state.phase === "running" ? Math.min(steps.length, max) : state.phase === "done" ? max : steps.length,
    max,
  };
}

/** Reads a `connection:benchmark` SSE payload, or null when it is not one. */
export function parseBenchmarkEvent(data: Record<string, unknown>): BenchmarkEvent | null {
  const types: BenchmarkEvent["type"][] = ["start", "step-start", "step", "done", "error"];
  return typeof data.runId === "string" && types.includes(data.type as BenchmarkEvent["type"])
    ? (data as unknown as BenchmarkEvent)
    : null;
}
