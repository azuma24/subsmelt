export type LlmProvider = "local" | "openai" | "anthropic" | "gemini";
export type LlmMode = "single" | "fallback" | "parallel";

/** The sampling temperature of a connection that sets none of its own. */
export const DEFAULT_TEMPERATURE = 0.3;
/** The range a connection's own temperature must fall in. */
export const TEMPERATURE_RANGE = { min: 0, max: 2 } as const;

/** One LLM connection as stored in the llm_connections setting. */
export interface LlmConnection {
  /** Stable identifier (e.g. "local", "openai", or a generated slug). */
  id: string;
  /** User-facing name. */
  label: string;
  provider: LlmProvider;
  apiKey: string;
  model: string;
  /** Only meaningful for local / OpenAI-compatible providers. */
  endpoint: string;
  enabled: boolean;
  /** Priority for fallback; tie-break for parallel. Lower runs first. */
  order: number;
  /**
   * Reasoning effort to ask for again when a reply runs into the output limit:
   * one of {@link REASONING_EFFORTS}, or {@link CUT_OFF_RETRY_OFF} to let such a
   * reply fail over to the next connection. Unset means
   * {@link DEFAULT_CUT_OFF_RETRY_EFFORT}. Local only: which value means "think
   * less" differs by server.
   */
  cutOffRetryEffort?: string;
  /** Sampling temperature for this connection's translations, in {@link TEMPERATURE_RANGE}; unset means {@link DEFAULT_TEMPERATURE}. */
  temperature?: number;
  /** Chunk requests this connection's server gets at once, in the global setting's range; unset means the global one. */
  parallelChunks?: number;
}

export const CUT_OFF_RETRY_OFF = "off";
/** Stops the reasoning of the one server it was measured on; a server that ignores it just answers again. */
export const DEFAULT_CUT_OFF_RETRY_EFFORT = "low";

/** The values a server may accept as `reasoning_effort`. */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high"] as const;

export const DEFAULT_LOCAL_ENDPOINT = "http://localhost:8000/v1";

/** Scheme, host and port: the server a request to `endpoint` reaches. */
export function endpointOrigin(endpoint: unknown): string {
  const raw = typeof endpoint === "string" ? endpoint.trim() : "";
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return raw;
  }
}

/** Whether a setting changed from `saved` to `next` points at another server, so a secret saved for `saved` must not follow it. */
export const movesToAnotherServer = (saved: string, next: string): boolean =>
  saved.trim() !== "" && endpointOrigin(next) !== endpointOrigin(saved);

/** The endpoint requests go to: a blank one means the local default. */
const requestEndpoint = (endpoint: unknown) =>
  (typeof endpoint === "string" && endpoint.trim()) || DEFAULT_LOCAL_ENDPOINT;

/** Whether a key saved on `saved` reaches the same server from `next`: the same provider at the same origin. */
export function sameKeyServer(
  saved: { provider?: unknown; endpoint?: unknown },
  next: { provider?: unknown; endpoint?: unknown },
): boolean {
  return (
    saved.provider === next.provider &&
    endpointOrigin(requestEndpoint(saved.endpoint)) === endpointOrigin(requestEndpoint(next.endpoint))
  );
}

/** GET /api/llm/status: the pool in fallback order, primary first. */
export type LlmConnectionState = "in_use" | "idle" | "offline" | "unknown";

export interface LlmConnectionStatus {
  id: string;
  label: string;
  model: string;
  /** host[:port], or the cloud provider's API host. */
  host: string;
  state: LlmConnectionState;
  /** Translating jobs on this connection; empty unless state is in_use. */
  jobIds: number[];
}

export interface LlmStatus {
  mode: LlmMode;
  connections: LlmConnectionStatus[];
}
