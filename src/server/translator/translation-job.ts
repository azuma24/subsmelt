import type { LlmMode, ResolvedConnection } from "../connections.js";
import type { UsageKind } from "../../shared/usage.js";
import { DependencyUnavailableError } from "../dependency-unavailable.js";
import { errorMessage } from "../errors.js";
import type { TokenUsage } from "./ai-client.js";
import { type ConnectionHealth, createConnectionHealth } from "./connection-health.js";
import type { TranslateFileOptions } from "./engine.js";
import { acquireWithinServerLimits, createServerGates, createSplitRun, type SplitRun } from "./split-run.js";
import type { SubtitleTranslation } from "./subtitle-translation.js";

/**
 * One translateFile run: its options, the connections it may use and the
 * subtitle it writes. It is built once and no phase reassigns it. Its mutable
 * parts each have one owner: `subtitle` its cues and progress, `health` the
 * connections' availability, and `abort` the job's own stop.
 */
export interface TranslationJob {
  readonly opts: TranslateFileOptions;
  readonly subtitle: SubtitleTranslation;
  readonly connections: ResolvedConnection[];
  readonly llmMode: LlmMode;
  /** Set when the queue sends this file's chunks to every connection at once. */
  readonly split: SplitRun | null;
  readonly health: ConnectionHealth;
  /** The caller's stop joined with the job's own abort; every LLM call listens to it. */
  readonly signal: AbortSignal;
  /** Stops every LLM call of the job. */
  abort(reason: unknown): void;
  /** Reports a connection's first answer and each change of the connection answering. */
  markUsed(conn: ResolvedConnection): void;
  usageFor(kind: UsageKind, conn: ResolvedConnection): ((usage: TokenUsage) => void) | undefined;
  /** `order` with busy connections moved to the back. */
  idleFirst(order: ResolvedConnection[]): ResolvedConnection[];
}

export function createTranslationJob(opts: TranslateFileOptions, subtitle: SubtitleTranslation): TranslationJob {
  const { connections, onUsage } = opts;
  if (connections.length === 0) throw new Error("No usable LLM connection configured");
  const split = opts.split ? createSplitRun(connections, opts.parallelByConnection ?? new Map()) : null;
  // One failed chunk worker fails the whole job, so its siblings must stop
  // calling the LLM and rewriting the partial instead of running the file to
  // completion for a job already marked error. Every LLM call listens to
  // this signal, which also relays the caller's stop request.
  const jobAbort = new AbortController();
  const signal = opts.abortSignal ? AbortSignal.any([opts.abortSignal, jobAbort.signal]) : jobAbort.signal;
  return {
    opts,
    subtitle,
    connections,
    llmMode: opts.llmMode || "single",
    split,
    health: jobHealth(opts, split, signal),
    signal,
    abort: (reason) => jobAbort.abort(reason),
    markUsed: connectionUseReporter(opts, subtitle),
    usageFor: (kind, connection) => (onUsage ? (u) => onUsage({ ...u, kind, connection }) : undefined),
    idleFirst: (order) => idleFirst(order, opts.isConnectionBusy),
  };
}

/** Connection probing, the per-job timeout breaker and the acquire/release wrapper (see connection-health.ts). */
function jobHealth(opts: TranslateFileOptions, split: SplitRun | null, signal: AbortSignal): ConnectionHealth {
  const { connections, parallelByConnection: limits } = opts;
  const reservedConnectionIds = new Set(opts.reservedConnectionIds ?? []);
  return createConnectionHealth({
    onConnectionUnavailable: opts.onConnectionUnavailable,
    onConnectionDropped: opts.onConnectionDropped,
    onRetry: opts.onRetry,
    acquireConnection: split
      ? split.acquire
      : limits
        ? acquireWithinServerLimits(createServerGates(connections, limits), opts.acquireConnection)
        : opts.acquireConnection,
    reservedConnectionIds: split ? [] : reservedConnectionIds,
    abortSignal: signal,
  });
}

function connectionUseReporter(
  opts: TranslateFileOptions,
  subtitle: SubtitleTranslation,
): (conn: ResolvedConnection) => void {
  const usedConnIds = new Set<string>();
  let lastActiveId: string | undefined;
  return (c) => {
    if (c.id !== lastActiveId) {
      lastActiveId = c.id;
      opts.onConnectionActive?.({ id: c.id, label: c.label });
    }
    if (usedConnIds.has(c.id)) return;
    usedConnIds.add(c.id);
    subtitle.credit(c.label);
    opts.onConnectionUsed?.({ id: c.id, label: c.label });
  };
}

// Busy connections stay in the order as a last resort: with no idle
// fallback, a slow answer still beats no answer.
export function idleFirst(
  order: ResolvedConnection[],
  isBusy: TranslateFileOptions["isConnectionBusy"],
): ResolvedConnection[] {
  if (!isBusy || order.length <= 1) return order;
  const busy = order.filter(isBusy);
  if (busy.length === 0 || busy.length === order.length) return order;
  return [...order.filter((conn) => !busy.includes(conn)), ...busy];
}

/**
 * Once no connection is left to ask, the job ends with the real error rather
 * than letting the per-line fallback pass source text through and save the job
 * as a successful translation. When none of them answered at all, the job is
 * not at fault, so it waits for a connection instead of failing.
 */
export function throwWhenEveryConnectionIsDown(
  job: Pick<TranslationJob, "connections" | "health">,
  failure: unknown,
): void {
  const { connections, health } = job;
  if (!connections.every((c) => health.isUnavailable(c.id) || health.isDisabled(c.id))) return;
  if (connections.every((c) => health.isUnreachable(c.id))) {
    throw new DependencyUnavailableError(`No LLM connection can be reached: ${errorMessage(failure)}`, {
      cause: failure,
      waitCause: health.answeredByProxy(connections[0].id) ? "proxy" : undefined,
    });
  }
  throw failure;
}

/**
 * The connections a worker's chunks try, in order. In parallel mode each worker
 * is assigned a primary connection (round-robin by index) and the remaining
 * connections act as per-chunk fallbacks; a split file gives each worker its
 * server's connection. In single and fallback modes the connections are tried
 * in their listed order.
 */
export function connectionOrder(job: TranslationJob, workerIndex: number): ResolvedConnection[] {
  const { connections, split } = job;
  if (split) {
    const primary = split.workerPrimaries[workerIndex];
    return job.idleFirst([primary, ...connections.filter((conn) => conn !== primary)]);
  }
  if (job.llmMode !== "parallel" || connections.length <= 1) return job.idleFirst(connections);
  const primaryIdx = workerIndex % connections.length;
  return job.idleFirst([connections[primaryIdx], ...connections.filter((_, i) => i !== primaryIdx)]);
}
