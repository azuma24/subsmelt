/** Something SubSmelt's work needs and does not own: the Whisper backend, or the LLM connections. */
export type Dependency = "whisper" | "llm";

/**
 * Why a dependency gave no usable answer.
 *
 * - `refused`: nothing listens at the address: the host is up but the service is off, or the port is wrong.
 * - `unreachable`: the host cannot be reached.
 * - `dns`: the host name does not resolve.
 * - `timeout`: the request got no answer in time.
 * - `proxy`: a gateway answered 502, 503 or 504 for it, with nothing of the dependency's own in the body.
 * - `tls`: the secure connection failed, such as an expired or untrusted certificate.
 * - `auth`: the dependency refused the token or key (401 or 403).
 * - `lost`: the connection broke while the dependency worked on the request.
 * - `busy`: the Whisper backend said it is busy with another transcription.
 */
export type WaitCause = "refused" | "unreachable" | "dns" | "timeout" | "proxy" | "tls" | "auth" | "lost" | "busy";

/** The parts of SubSmelt whose work can wait for a dependency. */
export type WaitingEngine = "translation" | "transcription" | "convert" | "youtube";

/** A dependency that work waits for, as the status band and the sidebar show it. */
export interface DependencyWaitStatus {
  dependency: Dependency;
  /** The engines with work waiting for it. */
  engines: WaitingEngine[];
  /** When the wait began, in ms since the epoch. */
  since: number;
  /** When the dependency is asked again, or null while it is being asked. */
  nextTryAt: number | null;
  cause: WaitCause;
  /** The last error, with no credentials in it. */
  lastError: string;
  /** When the outage had lasted DEPENDENCY_NOTICE_AFTER_MS and the one notice went out, or null before that. */
  noticeAt: number | null;
}

/** How long one outage lasts, whatever its causes, before the wait notifies the operator, once. */
export const DEPENDENCY_NOTICE_AFTER_MS = 30 * 60_000;
