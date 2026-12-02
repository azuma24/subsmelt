/** How one step of a connection benchmark ended. */
export type BenchmarkStepStatus = "ok" | "failed" | "over-budget";

/** One step: this many identical chunk requests sent to the server at once. */
export interface BenchmarkStep {
  concurrency: number;
  status: BenchmarkStepStatus;
  /** From sending the first request to the last one settling. */
  wallMs: number;
  /** Tokens the server streamed back across every request of the step. */
  outputTokens: number;
  /** A reply reported no usage, so its tokens were estimated from its characters. */
  tokensEstimated: boolean;
  tokensPerSecond: number;
  /** Median time a request took to finish; null when none finished. */
  medianLatencyMs: number | null;
  failures: number;
  /** The first failure's message. */
  error?: string;
}

/** Why the benchmark stopped. */
export type BenchmarkStop =
  /** Every planned step ran. */
  | "finished"
  /** Throughput grew by less than 10% over the step before. */
  | "plateau"
  /** A request failed. */
  | "failure"
  /** The median request took more than three times as long as in the step before. */
  | "latency"
  /** A step ran past its time budget. */
  | "over-budget"
  /** Too little of the whole run's time budget was left for another step. */
  | "time-budget"
  | "cancelled"
  /** The connection started translating a job. */
  | "busy";

export interface BenchmarkResult {
  steps: BenchmarkStep[];
  stoppedBy: BenchmarkStop;
  /** The lowest concurrency within 90% of the best throughput; null when no step succeeded. */
  recommended: number | null;
}

/** The concurrency limit a server reports about itself, and which kind of server reported it. */
export interface AdvertisedLimit {
  limit: number;
  /** e.g. "SGLang max_running_requests". */
  source: string;
}

/** POST /api/connections/benchmark/limit. */
export interface BenchmarkPreview {
  advertised: AdvertisedLimit | null;
  /** The concurrency of each step the benchmark would run. */
  plan: number[];
}

export type BenchmarkUpdate =
  | { type: "start"; plan: number[]; advertised: AdvertisedLimit | null }
  | { type: "step-start"; concurrency: number; index: number }
  | { type: "step"; step: BenchmarkStep }
  | { type: "done"; result: BenchmarkResult }
  | { type: "error"; message: string };

/** The `connection:benchmark` SSE event, tagged with the run it belongs to. */
export type BenchmarkEvent = { runId: string } & BenchmarkUpdate;
