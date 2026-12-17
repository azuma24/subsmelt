import { getAllSettings } from "./config.js";
import { DEFAULT_LOCAL_ENDPOINT } from "../shared/llm.js";
import { parseConnections, resolveRequestApiKey } from "./connections.js";
import { errorMessage, errorName } from "./errors.js";

// Basic SSRF guard for a caller-supplied `endpoint` override. We intentionally
// DO NOT block private/RFC1918 ranges — local LLM backends (e.g. localhost,
// 192.168.x.x) are the primary, legitimate use case here. We only reject values
// that don't parse as an http(s) URL, which stops `file://`, `gopher://`, etc.
// and obviously malformed input. Returns the normalized origin+path (trailing
// slashes stripped) or null when the value is unusable.
function sanitizeLlmEndpoint(raw: string): string | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return trimmed.replace(/\/+$/, "");
}

// Default timeout (ms) for the model-listing external fetches. Mirrors the
// SHORT_REQUEST_TIMEOUT_MS used by the transcription client so a stalled provider
// endpoint can't pin a worker indefinitely.
const MODELS_FETCH_TIMEOUT_MS = 10_000;

// fetch() with an AbortController timeout. On timeout, surfaces a clear
// "<label> timed out after Ns" error (mirrors fetchWithTimeout in
// transcription-client.ts).
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, label: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (errorName(error) === "AbortError") {
      throw new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The model-list request for a cloud provider: its fixed host and the auth it
 * expects. Also the cheapest call that proves a key still works, which is how
 * the sidebar status probes cloud connections. null for anything else.
 */
export function cloudModelsRequest(
  provider: string,
  apiKey: string,
): { url: string; headers: Record<string, string> } | null {
  switch (provider) {
    case "openai":
      return { url: "https://api.openai.com/v1/models", headers: { Authorization: `Bearer ${apiKey}` } };
    case "anthropic":
      return {
        url: "https://api.anthropic.com/v1/models",
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      };
    case "gemini":
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`,
        headers: {},
      };
    default:
      return null;
  }
}

/** What asking for a provider's models came to. */
export type ModelList =
  | { kind: "listed"; provider: string; models: string[] }
  /** The request cannot be sent: no key, or an endpoint that is not an http(s) URL. */
  | { kind: "unusable"; error: string }
  /** The provider answered with a non-OK status. */
  | { kind: "rejected"; upstreamStatus: number; error: string }
  | { kind: "failed"; error: string };

type Rejected = Extract<ModelList, { kind: "rejected" }>;

/** How a cloud provider's list is named in errors and narrowed to chat models. */
interface CloudList {
  label: string;
  pick: (ids: string[]) => string[];
}

const CLOUD_LISTS = new Map<string, CloudList>([
  [
    "openai",
    {
      label: "OpenAI",
      pick: (ids) => ids.filter((id) => ["gpt-", "o1", "o3", "o4"].some((prefix) => id.startsWith(prefix))).sort(),
    },
  ],
  ["anthropic", { label: "Anthropic", pick: (ids) => ids.sort() }],
  [
    "gemini",
    {
      label: "Gemini",
      pick: (ids) =>
        ids
          .map((name) => name.replace(/^models\//, ""))
          .filter((id) => id.startsWith("gemini"))
          .sort(),
    },
  ],
]);

// `keyOverride`/`endpointOverride` let a not-yet-saved connection card fetch
// its models; `connectionId` lets a saved card, whose key the client only sees
// redacted, use its saved key. The key is used only as an outbound auth
// header — it is never logged or echoed back.
export async function listModels(
  provider: string,
  keyOverride: string,
  endpointOverride: string,
  connectionId = "",
): Promise<ModelList> {
  const connections = parseConnections(getAllSettings());
  const requestKey = (target: string, endpoint: string) =>
    resolveRequestApiKey({ apiKey: keyOverride, connectionId, provider: target, endpoint }, connections);
  try {
    const cloud = CLOUD_LISTS.get(provider);
    if (cloud) return await listCloudModels(provider, cloud, requestKey(provider, ""));
    return await listLocalModels(endpointOverride, (endpoint) => requestKey("local", endpoint));
  } catch (e) {
    return { kind: "failed", error: errorMessage(e) || "Failed to list models" };
  }
}

async function listCloudModels(
  provider: string,
  { label, pick }: CloudList,
  apiKey: string | undefined,
): Promise<ModelList> {
  if (!apiKey) return { kind: "unusable", error: `No ${label} API key configured` };
  const request = cloudModelsRequest(provider, apiKey)!;
  const ids = await fetchModelIds(request.url, request.headers, label);
  return Array.isArray(ids) ? { kind: "listed", provider, models: pick(ids) } : ids;
}

/** A local or OpenAI-compatible endpoint, with only the request's key or the key of the saved connection it names. */
async function listLocalModels(
  endpointOverride: string,
  keyFor: (endpoint: string) => string | undefined,
): Promise<ModelList> {
  const endpoint = endpointOverride ? sanitizeLlmEndpoint(endpointOverride) : DEFAULT_LOCAL_ENDPOINT;
  if (!endpoint) return { kind: "unusable", error: "Invalid endpoint: must be an http(s) URL" };
  const apiKey = keyFor(endpoint);
  const ids = await fetchModelIds(`${endpoint}/models`, apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, "LLM");
  return Array.isArray(ids) ? { kind: "listed", provider: "local", models: ids } : ids;
}

async function fetchModelIds(
  url: string,
  headers: Record<string, string>,
  label: string,
): Promise<string[] | Rejected> {
  const resp = await fetchWithTimeout(url, { headers }, MODELS_FETCH_TIMEOUT_MS, `${label} model list`);
  if (!resp.ok) return { kind: "rejected", upstreamStatus: resp.status, error: `${label} returned ${resp.status}` };
  return modelIds((await resp.json()) as ModelListResponse);
}

/** What the model-list endpoints answer: OpenAI's { data: [{ id }] }, Gemini's { models: [{ name }] }, or a bare list. */
interface ModelListResponse {
  data?: unknown;
  models?: unknown;
}

/** The model ids in a model-list response, whichever of the shapes it uses. */
function modelIds(data: ModelListResponse | null | undefined): string[] {
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return list
    .map((entry: unknown) => {
      if (typeof entry === "string") return entry;
      const item = entry as { id?: unknown; name?: unknown } | null;
      return typeof item?.id === "string" ? item.id : typeof item?.name === "string" ? item.name : null;
    })
    .filter((id): id is string => typeof id === "string");
}
