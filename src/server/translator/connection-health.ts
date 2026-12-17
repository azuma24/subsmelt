import type { ResolvedConnection } from "../connections.js";
import { isOwnErrorBody, responseWaitCause } from "../dependency-unavailable.js";
import { errorCauseMessage, errorMessage, errorStatus } from "../errors.js";
import { controlledAbortError, isTransportFailure } from "./ai-client.js";

/**
 * Per-job connection health: availability probing, the timeout breaker, and the
 * acquire/release wrapper.
 *
 * This lived as a set of closures inside `translateFile`, which meant none of it
 * could be tested — including the breaker that decides when to stop hammering a
 * backend that has stopped answering. Everything here is state scoped to one
 * job, so it is created per call rather than shared at module level.
 */

/** Timeouts in a row on one connection before it is dropped for the rest of the job. */
export const CONNECTION_TIMEOUT_LIMIT = 3;
/** Attempts made to reach a connection's /models endpoint before giving up. */
export const OFFLINE_ATTEMPTS = 5;
/** Delay between availability probes, and the probe's own timeout. */
export const OFFLINE_RETRY_MS = 5_000;

export interface ConnectionEvent {
  id: string;
  label: string;
  error: string;
}

export interface ConnectionHealthOptions {
  /** The availability probe failed every attempt: the connection is down. */
  onConnectionUnavailable?: (info: ConnectionEvent) => void;
  /** The timeout breaker tripped: the connection is skipped for this job only. */
  onConnectionDropped?: (info: ConnectionEvent) => void;
  onRetry?: (attempt: number, error: unknown, backoff: number, maxRetries?: number) => void;
  /** Serializes requests per connection; returns a release function. */
  acquireConnection?: (conn: ResolvedConnection, signal?: AbortSignal) => Promise<() => void>;
  /** Connections the caller already holds a lock for — do not re-acquire. */
  reservedConnectionIds?: Iterable<string>;
  abortSignal?: AbortSignal;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests; defaults to a real timer. */
  delayImpl?: (ms: number) => Promise<void>;
}

export interface ConnectionHealth {
  /** Record a failure; transport stalls count toward the breaker. */
  noteFailure(conn: ResolvedConnection, error: unknown): void;
  /** Record an answered request: the breaker counts only stalls in a row. */
  noteSuccess(conn: ResolvedConnection): void;
  /** The subset of `order` not yet dropped by the breaker. */
  live(order: ResolvedConnection[]): ResolvedConnection[];
  isDisabled(id: string): boolean;
  /** True once a probe has failed all its attempts for this connection. */
  isUnavailable(id: string): boolean;
  /** True once a probe has failed all its attempts without a single answer of the host's own. */
  isUnreachable(id: string): boolean;
  /** True when only a proxy answered for an unreachable connection. */
  answeredByProxy(id: string): boolean;
  /** Probe availability once per job; throws when the connection is unreachable. */
  ensureReady(conn: ResolvedConnection, signal?: AbortSignal): Promise<void>;
  /** ensureReady + lock acquisition around `fn`, releasing in a finally; a transport failure probes the connection again. */
  withConnection<T>(conn: ResolvedConnection, fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/**
 * URL of a connection's /models endpoint, or null when probing does not apply.
 *
 * Cloud SDK providers do not share a single /models endpoint or auth shape; they
 * fail fast inside their own SDK call. The probe exists for local and
 * OpenAI-compatible hosts, where an offline LM Studio/Ollama/vLLM would
 * otherwise be retried on every chunk.
 */
export function connectionModelsUrl(conn: ResolvedConnection): string | null {
  if (conn.provider) return null;
  try {
    const base = new URL(conn.apiHost);
    base.pathname = `${base.pathname.replace(/\/$/, "")}/models`;
    base.search = "";
    base.hash = "";
    return base.toString();
  } catch {
    return null;
  }
}

/** A gateway answered for the host with a 502, 503 or 504 page of its own, so the host is away rather than failing the request. */
export function proxyAnswered(error: unknown): boolean {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    const status = errorStatus(cause);
    if (status === undefined) continue;
    const body = (cause as { responseBody?: unknown }).responseBody;
    return responseWaitCause(status, typeof body === "string" && isOwnErrorBody(body)) === "proxy";
  }
  return false;
}

/** Best-effort human message from a probe failure. */
export function offlineMessage(error: unknown): string {
  return errorMessage(error) || errorCauseMessage(error) || "connection unavailable";
}

/** One GET of the connection's /models, given up after OFFLINE_RETRY_MS. Rejects when nothing answered. */
function requestModels(
  conn: ResolvedConnection,
  modelsUrl: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("connection_probe_timeout"), OFFLINE_RETRY_MS);
  return fetchImpl(modelsUrl, {
    method: "GET",
    headers: conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : undefined,
    signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
  }).finally(() => clearTimeout(timer));
}

/**
 * Whether anything answers at the connection's address. Any HTTP status
 * counts, since a host that refuses the key is there and a job run on it says
 * why. A connection with nothing to probe counts as answering.
 */
export async function connectionAnswers(conn: ResolvedConnection): Promise<boolean> {
  const modelsUrl = connectionModelsUrl(conn);
  if (!modelsUrl) return true;
  return requestModels(conn, modelsUrl, fetch).then(
    () => true,
    () => false,
  );
}

/** Resolves with `wait`, or rejects as soon as the signal aborts. */
function untilAborted(wait: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return wait;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(controlledAbortError(signal));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    void wait.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, reject);
  });
}

export function createConnectionHealth(options: ConnectionHealthOptions = {}): ConnectionHealth {
  const fetchImpl = options.fetchImpl ?? fetch;
  const delay = options.delayImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const reserved = new Set(options.reservedConnectionIds ?? []);

  const timeoutCounts = new Map<string, number>();
  const disabled = new Set<string>();
  const unavailable = new Set<string>();
  const unreachable = new Set<string>();
  const proxied = new Set<string>();
  const verified = new Set<string>();

  function noteFailure(conn: ResolvedConnection, error: unknown): void {
    if (!isTransportFailure(error)) return;
    const count = (timeoutCounts.get(conn.id) ?? 0) + 1;
    timeoutCounts.set(conn.id, count);
    if (count >= CONNECTION_TIMEOUT_LIMIT && !disabled.has(conn.id)) {
      disabled.add(conn.id);
      options.onConnectionDropped?.({
        id: conn.id,
        label: conn.label,
        error: `${count} timeouts in a row — skipping for the rest of this job`,
      });
    }
  }

  function noteSuccess(conn: ResolvedConnection): void {
    timeoutCounts.delete(conn.id);
  }

  async function ensureReady(conn: ResolvedConnection, signal = options.abortSignal): Promise<void> {
    if (unavailable.has(conn.id)) {
      throw new Error(`Connection marked unavailable: ${conn.label}`);
    }
    if (verified.has(conn.id)) return;

    const modelsUrl = connectionModelsUrl(conn);
    if (!modelsUrl) {
      verified.add(conn.id);
      return;
    }

    let lastErr: unknown;
    let answered = false;
    let byProxy = false;
    for (let attempt = 1; attempt <= OFFLINE_ATTEMPTS; attempt++) {
      // Only a deliberate per-job cancel keeps its identity; every other abort
      // reads as a queue stop.
      if (signal?.aborted) throw controlledAbortError(signal);
      // Another worker's probe of this connection may have settled it meanwhile.
      if (verified.has(conn.id)) return;
      if (unavailable.has(conn.id)) throw new Error(`Connection marked unavailable: ${conn.label}`);
      try {
        const res = await requestModels(conn, modelsUrl, fetchImpl, signal);
        if (!res.ok && responseWaitCause(res.status, isOwnErrorBody(await res.text().catch(() => ""))) === "proxy") {
          byProxy = true;
          throw new Error(`HTTP ${res.status} from a proxy at ${modelsUrl}`);
        }
        answered = true;
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${modelsUrl}`);
        verified.add(conn.id);
        return;
      } catch (error) {
        if (signal?.aborted) throw controlledAbortError(signal);
        lastErr = error;
        if (attempt >= OFFLINE_ATTEMPTS) break;
        options.onRetry?.(attempt, error, OFFLINE_RETRY_MS, OFFLINE_ATTEMPTS);
        await untilAborted(delay(OFFLINE_RETRY_MS), signal);
      }
    }

    const error = offlineMessage(lastErr);
    if (verified.has(conn.id)) return;
    if (!unavailable.has(conn.id)) {
      unavailable.add(conn.id);
      if (!answered) unreachable.add(conn.id);
      if (!answered && byProxy) proxied.add(conn.id);
      options.onConnectionUnavailable?.({ id: conn.id, label: conn.label, error });
    }
    throw new Error(`Connection unavailable after ${OFFLINE_ATTEMPTS} attempts: ${conn.label} — ${error}`);
  }

  async function withConnection<T>(conn: ResolvedConnection, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await ensureReady(conn, signal);
    try {
      return await withLock(conn, fn, signal);
    } catch (error) {
      // A connection that answered earlier may have gone. Probe it again before the
      // breaker hides it, so an outage that starts mid-job reads as unreachable.
      if (isTransportFailure(error) || proxyAnswered(error)) await probeAgain(conn, signal);
      throw error;
    }
  }

  async function withLock<T>(conn: ResolvedConnection, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = reserved.has(conn.id) ? undefined : await options.acquireConnection?.(conn, signal);
    try {
      return await fn();
    } finally {
      release?.();
    }
  }

  /** Records the verdict in the connection's state. Only a stop or cancel escapes. */
  async function probeAgain(conn: ResolvedConnection, signal = options.abortSignal): Promise<void> {
    verified.delete(conn.id);
    try {
      await ensureReady(conn, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }

  return {
    noteFailure,
    noteSuccess,
    live: (order) => order.filter((conn) => !disabled.has(conn.id)),
    isDisabled: (id) => disabled.has(id),
    isUnavailable: (id) => unavailable.has(id),
    isUnreachable: (id) => unreachable.has(id),
    answeredByProxy: (id) => proxied.has(id),
    ensureReady,
    withConnection,
  };
}
