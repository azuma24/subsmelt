import type { Dependency, WaitCause } from "../shared/dependency-wait.js";

export interface DependencyUnavailableOptions extends ErrorOptions {
  dependency?: Dependency;
  /** Read from the cause when left out, and `unreachable` when the cause says nothing. */
  waitCause?: WaitCause;
}

/**
 * Work that cannot run because something it needs does not answer, such as
 * every LLM connection or the transcription backend. Nothing is wrong with the
 * work itself, so it waits and runs again once the dependency answers, instead
 * of ending as an error the user has to retry by hand.
 */
export class DependencyUnavailableError extends Error {
  readonly dependency: Dependency;
  readonly waitCause: WaitCause;
  constructor(message: string, options: DependencyUnavailableOptions = {}) {
    super(message, options);
    this.name = "DependencyUnavailableError";
    this.dependency = options.dependency ?? "llm";
    this.waitCause = options.waitCause ?? transportWaitCause(options.cause) ?? "unreachable";
  }
}

const MINUTE_MS = 60_000;

/** How long waiting work leaves the dependency alone before asking again; the last delay repeats. */
const DEPENDENCY_RETRY_DELAYS_MS = [1 * MINUTE_MS, 2 * MINUTE_MS, 5 * MINUTE_MS, 10 * MINUTE_MS] as const;

/** The delay before the next ask, after `failedAsks` asks that found the dependency still away. */
export function dependencyRetryDelayMs(failedAsks: number): number {
  return DEPENDENCY_RETRY_DELAYS_MS[Math.min(failedAsks, DEPENDENCY_RETRY_DELAYS_MS.length - 1)];
}

const CAUSE_BY_CODE: Record<string, WaitCause> = {
  ECONNREFUSED: "refused",
  EHOSTUNREACH: "unreachable",
  EHOSTDOWN: "unreachable",
  ENETUNREACH: "unreachable",
  ENOTFOUND: "dns",
  EAI_AGAIN: "dns",
  ETIMEDOUT: "timeout",
  UND_ERR_CONNECT_TIMEOUT: "timeout",
  UND_ERR_HEADERS_TIMEOUT: "timeout",
  ECONNRESET: "lost",
  EPIPE: "lost",
  UND_ERR_SOCKET: "lost",
  EPROTO: "tls",
};

/** Node's certificate and TLS failures: an expired, self-signed, mismatched or untrusted certificate, or HTTPS sent to a plain-HTTP port. */
const TLS_CODE =
  /^(CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_(GET|VERIFY)_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)/;

/**
 * Why a request never got an answer from its dependency, read from `error`
 * and the causes under it; null when it says nothing of the kind, so the error
 * is about the work.
 */
export function transportWaitCause(error: unknown): WaitCause | null {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof DependencyUnavailableError) return cause.waitCause;
    if (cause.name === "TimeoutError") return "timeout";
    const { code } = cause as { code?: unknown };
    if (typeof code !== "string") continue;
    const known = CAUSE_BY_CODE[code];
    if (known) return known;
    if (TLS_CODE.test(code)) return "tls";
  }
  return null;
}

/** Statuses a gateway answers in place of a dependency it cannot reach. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);
/** Statuses of a dependency that refuses the configured token or key. */
const REFUSED_CREDENTIAL_STATUSES = new Set([401, 403]);

/**
 * Why an HTTP answer does not come from a dependency able to take the work:
 * a gateway's 502, 503 or 504 with nothing of the dependency's own in the
 * body, or a refused token. Null when the answer is the dependency's own, so
 * an error in it is about the work.
 */
export function responseWaitCause(status: number, ownBody: boolean): WaitCause | null {
  if (GATEWAY_STATUSES.has(status) && !ownBody) return "proxy";
  if (REFUSED_CREDENTIAL_STATUSES.has(status)) return "auth";
  return null;
}

/** True when an error body is a JSON object the dependency wrote, with an error, detail or message in it, not a gateway's page. */
export function isOwnErrorBody(text: string): boolean {
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === "object" && body !== null && ["error", "detail", "message"].some((key) => key in body);
  } catch {
    return false;
  }
}

/** What an outage error says at its most specific: the message of the deepest cause with a code, such as "connect ECONNREFUSED 10.0.0.5:8001", or the error's own. */
export function outageMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (typeof (cause as { code?: unknown }).code === "string" && cause.message) message = cause.message;
  }
  return message;
}
