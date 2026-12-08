import { logger } from "./logger.js";
import type { CloudProvider } from "./translator/ai-client.js";
import {
  CUT_OFF_RETRY_OFF,
  DEFAULT_CUT_OFF_RETRY_EFFORT,
  DEFAULT_LOCAL_ENDPOINT,
  REASONING_EFFORTS,
  sameKeyServer,
  type LlmConnection,
  type LlmMode,
} from "../shared/llm.js";
import { SETTINGS } from "../shared/settings.js";
import { TEMPERATURE_RANGE } from "../shared/llm.js";

// ── Multi-connection model ────────────────────────────────────────────────
//
// SubSmelt supports multiple LLM "connections" that can be used in three modes:
//   - single:   one active connection (legacy behavior)
//   - fallback: ordered list; cascade to the next connection when one fails
//   - parallel: distribute chunks across connections for throughput
//
// Connections are stored as a JSON string under the `llm_connections` setting.
// A fresh install starts from DEFAULT_CONNECTIONS.

export type { LlmConnection, LlmMode };

/** The connection a test or benchmark request names, before it joins a pool. */
export interface RequestedConnection {
  apiKey: string;
  apiHost: string;
  model: string;
  provider?: CloudProvider;
  cutOffRetryEffort?: string;
  temperature: number;
}

/** A connection resolved into the shape the translator consumes. */
export interface ResolvedConnection {
  id: string;
  label: string;
  /** undefined for local → routed through the OpenAI-compatible client. */
  provider?: CloudProvider;
  apiKey: string;
  apiHost: string;
  model: string;
  /** The effort a cut-off reply is asked for again at; unset when the connection turned the retry off. */
  cutOffRetryEffort?: string;
  /** Overrides the global temperature for this connection's translations. */
  temperature?: number;
  /** Overrides the global parallel_chunks for this connection's server. */
  parallelChunks?: number;
}

const ALL_PROVIDERS: CloudProvider[] = ["local", "openai", "anthropic", "gemini"];

function providerLabel(p: CloudProvider): string {
  switch (p) {
    case "openai":
      return "OpenAI";
    case "anthropic":
      return "Anthropic";
    case "gemini":
      return "Gemini";
    default:
      return "Local";
  }
}

/** The list a fresh install starts with: a local server with no model, so nothing counts as set up yet. */
export const DEFAULT_CONNECTIONS: readonly LlmConnection[] = [
  {
    id: "local",
    label: "Local",
    provider: "local",
    apiKey: "",
    model: "",
    endpoint: DEFAULT_LOCAL_ENDPOINT,
    enabled: true,
    order: 0,
  },
];

const RETIRED_CLOUD_PROVIDERS = ["openai", "anthropic", "gemini"] as const;

/**
 * The connections a config saved before multi-connection support describes
 * with its single-connection keys, or null when it has none. Restoring such a
 * backup keeps its LLM setup instead of starting from the default list.
 */
export function connectionsFromSingleConnectionSettings(s: Record<string, string>): LlmConnection[] | null {
  const cloud = RETIRED_CLOUD_PROVIDERS.filter((p) => s[`cloud_api_key_${p}`]);
  if (!s.llm_endpoint && !s.model && !s.api_key && cloud.length === 0) return null;
  return [
    {
      id: "local",
      label: "Local",
      provider: "local",
      apiKey: s.api_key || "",
      model: s.model || "",
      endpoint: s.llm_endpoint || DEFAULT_LOCAL_ENDPOINT,
      enabled: true,
      order: 0,
    },
    ...cloud.map((p, i) => ({
      id: p,
      label: providerLabel(p),
      provider: p,
      apiKey: s[`cloud_api_key_${p}`],
      model: s[`cloud_model_${p}`] || "",
      endpoint: "",
      enabled: true,
      order: i + 1,
    })),
  ];
}

/** The stored choice, kept as stored so saving a connection never turns "unset" into a value. */
function cutOffRetryEffortOf(provider: CloudProvider, value: unknown): string | undefined {
  if (provider !== "local") return undefined;
  return value === CUT_OFF_RETRY_OFF ? CUT_OFF_RETRY_OFF : REASONING_EFFORTS.find((effort) => effort === value);
}

/** The effort a connection's cut-off replies are asked for again at, from its stored choice; none when off or not local. */
export function effectiveCutOffRetryEffort(provider: CloudProvider, stored: unknown): string | undefined {
  const choice = cutOffRetryEffortOf(provider, stored);
  if (provider !== "local" || choice === CUT_OFF_RETRY_OFF) return undefined;
  return choice ?? DEFAULT_CUT_OFF_RETRY_EFFORT;
}

/** A connection's own temperature: a number in the allowed range, else none. */
export function connectionTemperatureOf(value: unknown): number | undefined {
  const { min, max } = TEMPERATURE_RANGE;
  return typeof value === "number" && value >= min && value <= max ? value : undefined;
}

/** A connection's own parallel chunks: a whole number in the global setting's range, else none. */
export function connectionParallelChunksOf(value: unknown): number | undefined {
  const { min, max } = SETTINGS.parallel_chunks;
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

function normalizeConnection(c: unknown, index: number): LlmConnection {
  const obj = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
  const provider = (ALL_PROVIDERS.includes(obj.provider as CloudProvider) ? obj.provider : "local") as CloudProvider;
  return {
    id: String(obj.id || provider || `conn-${index}`),
    label: String(obj.label || providerLabel(provider)),
    provider,
    apiKey: String(obj.apiKey || ""),
    model: String(obj.model || ""),
    endpoint: String(obj.endpoint || (provider === "local" ? DEFAULT_LOCAL_ENDPOINT : "")),
    enabled: obj.enabled !== false,
    order: typeof obj.order === "number" ? obj.order : index,
    cutOffRetryEffort: cutOffRetryEffortOf(provider, obj.cutOffRetryEffort),
    temperature: connectionTemperatureOf(obj.temperature),
    parallelChunks: connectionParallelChunksOf(obj.parallelChunks),
  };
}

/** Parse the `llm_connections` setting. Falls back to the default list when the setting is empty or invalid. */
export function parseConnections(s: Record<string, string>): LlmConnection[] {
  const raw = s.llm_connections;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length > 0) {
        return arr.map(normalizeConnection);
      }
      // Warn so a malformed `llm_connections` setting isn't silently ignored.
      logger.warn("system", "llm_connections parsed to a non-array (or empty); using the default connection");
    } catch {
      // fall through to the default list
    }
  }
  return DEFAULT_CONNECTIONS.map((connection) => ({ ...connection }));
}

/** GET /api/settings sends this in place of every stored secret. */
export const REDACTED_SECRET = "__SUBSMELT_SECRET_REDACTED__";

/** The settings API only exposes fields it understands, even on hand-edited configs. */
export function readConnectionList(raw: string): LlmConnection[] | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const connections: LlmConnection[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const { id, label, provider, apiKey, model, endpoint, enabled, order, temperature, parallelChunks } =
      item as Record<string, unknown>;
    const resolvedProvider = ALL_PROVIDERS.find((entry) => entry === provider);
    if (
      (id !== undefined && (typeof id !== "string" || !id.trim())) ||
      (provider !== undefined && !resolvedProvider) ||
      (label !== undefined && typeof label !== "string") ||
      (apiKey !== undefined && typeof apiKey !== "string") ||
      (model !== undefined && typeof model !== "string") ||
      (endpoint !== undefined && typeof endpoint !== "string") ||
      (enabled !== undefined && typeof enabled !== "boolean") ||
      (order !== undefined && (typeof order !== "number" || !Number.isFinite(order))) ||
      (temperature !== undefined && connectionTemperatureOf(temperature) === undefined) ||
      (parallelChunks !== undefined && connectionParallelChunksOf(parallelChunks) === undefined)
    )
      return null;
    const defaults = normalizeConnection(item, connections.length);
    if (ids.has(defaults.id)) return null;
    connections.push({ ...defaults, label: label ?? defaults.label, endpoint: endpoint ?? defaults.endpoint });
    ids.add(defaults.id);
  }
  return connections;
}

function savedKeyHolder(id: unknown, stored: LlmConnection[]): LlmConnection | undefined {
  return stored.find((c) => c.id === id && c.apiKey && c.apiKey !== REDACTED_SECRET);
}

/**
 * Put stored keys back into an `llm_connections` value posted by a client that
 * only saw them redacted. `stored` must be the effective list GET redacted.
 * A key stays with the server it was saved for, and the marker is never kept
 * as a key: with nothing to restore, the key becomes "".
 */
export function restoreRedactedApiKeys(value: string, stored: LlmConnection[]): string {
  let incoming: unknown;
  try {
    incoming = JSON.parse(value);
  } catch {
    return value;
  }
  if (!Array.isArray(incoming)) return value;
  return JSON.stringify(
    incoming.map((connection) => {
      if (!connection || typeof connection !== "object" || connection.apiKey !== REDACTED_SECRET) {
        return connection;
      }
      const saved = savedKeyHolder(connection.id, stored);
      return { ...connection, apiKey: saved && sameKeyServer(saved, connection) ? saved.apiKey : "" };
    }),
  );
}

/** Labels of posted connections that send the marker for a saved key to another server than the key's. */
export function connectionsLeavingTheirKey(posted: LlmConnection[], stored: LlmConnection[]): string[] {
  return posted
    .filter((connection) => {
      if (connection.apiKey !== REDACTED_SECRET) return false;
      const saved = savedKeyHolder(connection.id, stored);
      return saved !== undefined && !sameKeyServer(saved, connection);
    })
    .map((connection) => connection.label);
}

const trimTrailingSlashes = (url: string) => url.trim().replace(/\/+$/, "");

/**
 * The key for a test or model-list request. A key the request carries wins;
 * the redaction marker counts as none. Otherwise the saved connection named by
 * `connectionId` lends its key, but only to where it was saved for: the same
 * provider and, for local, the same endpoint (`endpoint` is the one the request
 * will call). Cloud providers ignore the endpoint and always call their own host.
 */
export function resolveRequestApiKey(
  request: { apiKey?: string; connectionId?: string; provider: string; endpoint: string },
  connections: LlmConnection[],
): string | undefined {
  if (request.apiKey && request.apiKey !== REDACTED_SECRET) return request.apiKey;
  const saved = connections.find((c) => c.id === request.connectionId);
  if (!saved?.apiKey || saved.provider !== request.provider) return undefined;
  if (saved.provider === "local" && trimTrailingSlashes(saved.endpoint) !== trimTrailingSlashes(request.endpoint)) {
    return undefined;
  }
  return saved.apiKey;
}

function toResolved(c: LlmConnection): ResolvedConnection {
  return {
    id: c.id,
    label: c.label,
    provider: c.provider === "local" ? undefined : c.provider,
    apiKey: c.apiKey,
    apiHost: c.endpoint || DEFAULT_LOCAL_ENDPOINT,
    model: c.model,
    cutOffRetryEffort: effectiveCutOffRetryEffort(c.provider, c.cutOffRetryEffort),
    temperature: c.temperature,
    parallelChunks: c.parallelChunks,
  };
}

/** A connection is usable if it has a model and (for cloud) an API key. */
function isUsable(c: LlmConnection): boolean {
  return Boolean(c.model) && (c.provider === "local" || Boolean(c.apiKey));
}

/** Has an LLM been set up: is any enabled connection usable? Drives the setup checklist and the status pill. */
export function llmConfigured(connections: LlmConnection[]): boolean {
  return connections.some((c) => c.enabled && isUsable(c));
}

/**
 * Resolve the active connection pool for a translation job.
 * - single:   the active connection only (legacy behavior).
 * - fallback/parallel: all enabled, usable connections sorted by order.
 */
export function resolveConnectionPool(s: Record<string, string>): {
  mode: LlmMode;
  pool: ResolvedConnection[];
  all: LlmConnection[];
} {
  const all = parseConnections(s);
  const mode = (["single", "fallback", "parallel"].includes(s.llm_mode) ? s.llm_mode : "single") as LlmMode;

  let chosen: LlmConnection[];
  if (mode === "single") {
    const activeId = s.active_connection_id || "local";
    const matched = all.find((c) => c.id === activeId);
    if (!matched && all.length > 0) {
      // Behavior unchanged (use all[0]), but warn so a stale/invalid active id
      // isn't silently resolved to an unexpected connection.
      logger.warn("system", `Active connection id "${activeId}" not found; falling back to "${all[0].id}"`);
    }
    const active = matched || all[0];
    chosen = active ? [active] : [];
  } else {
    chosen = all.filter((c) => c.enabled && isUsable(c)).sort((a, b) => a.order - b.order);
    if (chosen.length === 0) {
      const first = all[0];
      chosen = first ? [first] : [];
    }
  }

  return { mode, pool: chosen.map(toResolved), all };
}
