/** The levels the app logs at, loudest first. */
export const LOG_LEVELS = ["error", "warn", "info"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** The windows GET /api/logs/summary reports over: hourly bars for 24h, daily otherwise. */
export const LOG_SUMMARY_RANGES = ["24h", "7d", "30d"] as const;
export type LogSummaryRange = (typeof LOG_SUMMARY_RANGES)[number];

export type LogLevelCounts = Record<LogLevel, number>;

export interface LogCounts extends LogLevelCounts {
  total: number;
}

/** One bar of the volume chart: [start, end) in ISO, UTC. */
export interface LogBucket extends LogCounts {
  start: string;
  end: string;
}

export interface LogCategoryCounts extends LogCounts {
  category: string;
}

/** Error or warning messages that read the same once numbers and paths are masked. */
export interface LogProblem {
  level: Exclude<LogLevel, "info">;
  /** The masked message; GET /api/logs?pattern= filters the list by it. */
  pattern: string;
  /** The newest message in the group, as logged. */
  sample: string;
  category: string;
  count: number;
  lastSeen: string;
}

/** GET /api/logs/summary. */
export interface LogSummary {
  range: LogSummaryRange;
  from: string;
  to: string;
  bucket: "hour" | "day";
  totals: LogCounts;
  /** The equal period just before `from`; null when retention has already pruned it. */
  previous: LogCounts | null;
  /** Every bucket in the range, empty ones included, oldest first. */
  buckets: LogBucket[];
  /** Busiest first. */
  categories: LogCategoryCounts[];
  /** Most frequent first, at most eight. */
  problems: LogProblem[];
}
