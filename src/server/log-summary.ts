import db, { LOG_RETENTION_DAYS } from "./db.js";
import type {
  LogBucket,
  LogCategoryCounts,
  LogCounts,
  LogProblem,
  LogSummary,
  LogSummaryRange,
} from "../shared/logs.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const PROBLEM_LIMIT = 8;

const BUCKETS: Record<LogSummaryRange, { unit: LogSummary["bucket"]; count: number }> = {
  "24h": { unit: "hour", count: 24 },
  "7d": { unit: "day", count: 7 },
  "30d": { unit: "day", count: 30 },
};
const UNIT_MS = { hour: HOUR_MS, day: DAY_MS };
// ISO timestamps sort as text, so a prefix is the bucket key: "2026-12-02T10" or "2026-12-02".
const KEY_LENGTH = { hour: 13, day: 10 };

const LEVEL_SUMS = `COALESCE(SUM(level = 'error'), 0) AS error, COALESCE(SUM(level = 'warn'), 0) AS warn,
  COALESCE(SUM(level = 'info'), 0) AS info, COUNT(*) AS total`;
const IN_RANGE = "timestamp >= @from AND timestamp < @to";

const floorTo = (ms: number, unit: number) => Math.floor(ms / unit) * unit;

function bucketsFrom(rows: Array<LogCounts & { key: string }>, from: number, count: number, unit: "hour" | "day") {
  const byKey = new Map(rows.map(({ key, ...counts }) => [key, counts]));
  return Array.from({ length: count }, (_, i): LogBucket => {
    const start = new Date(from + i * UNIT_MS[unit]).toISOString();
    const end = new Date(from + (i + 1) * UNIT_MS[unit]).toISOString();
    const counts = byKey.get(start.slice(0, KEY_LENGTH[unit])) ?? { error: 0, warn: 0, info: 0, total: 0 };
    return { start, end, ...counts };
  });
}

const sumCounts = (buckets: LogCounts[]): LogCounts =>
  buckets.reduce(
    (sum, b) => ({
      error: sum.error + b.error,
      warn: sum.warn + b.warn,
      info: sum.info + b.info,
      total: sum.total + b.total,
    }),
    { error: 0, warn: 0, info: 0, total: 0 },
  );

/** The log table summarised over `range`, the current hour or day last. */
export function buildLogSummary(range: LogSummaryRange, now: Date = new Date()): LogSummary {
  const { unit, count } = BUCKETS[range];
  const to = floorTo(now.getTime(), UNIT_MS[unit]) + UNIT_MS[unit];
  const from = to - count * UNIT_MS[unit];
  const params = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };

  const bucketRows = db
    .prepare(
      `SELECT substr(timestamp, 1, ${KEY_LENGTH[unit]}) AS key, ${LEVEL_SUMS}
      FROM logs WHERE ${IN_RANGE} GROUP BY key`,
    )
    .all(params) as Array<LogCounts & { key: string }>;
  const buckets = bucketsFrom(bucketRows, from, count, unit);

  // The current bucket is still filling, so "previous" spans the same elapsed time, not the full range.
  const previousFrom = from - (now.getTime() - from);
  const previous =
    previousFrom < now.getTime() - LOG_RETENTION_DAYS * DAY_MS
      ? null
      : (db
          .prepare(`SELECT ${LEVEL_SUMS} FROM logs WHERE ${IN_RANGE}`)
          .get({ from: new Date(previousFrom).toISOString(), to: params.from }) as LogCounts);

  const categories = db
    .prepare(
      `SELECT category, ${LEVEL_SUMS} FROM logs WHERE ${IN_RANGE}
      GROUP BY category ORDER BY total DESC, category`,
    )
    .all(params) as LogCategoryCounts[];

  // With one MAX() in the select, SQLite takes the bare columns from that row: the group's newest entry.
  const problems = (
    db
      .prepare(
        `SELECT level, log_pattern(message) AS pattern, message AS sample, category, timestamp AS lastSeen,
          COUNT(*) AS count, MAX(id) AS latest
        FROM logs WHERE ${IN_RANGE} AND level IN ('error', 'warn')
        GROUP BY level, pattern ORDER BY count DESC, latest DESC LIMIT ${PROBLEM_LIMIT}`,
      )
      .all(params) as Array<LogProblem & { latest: number }>
  ).map(({ latest: _, ...problem }) => problem);

  return {
    range,
    from: params.from,
    to: params.to,
    bucket: unit,
    totals: sumCounts(buckets),
    previous,
    buckets,
    categories,
    problems,
  };
}
