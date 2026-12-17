import type { AdvertisedLimit } from "../../shared/benchmark.js";
import { isSafeHttpUrl } from "./context-probe.js";

/** Each probe gets this long; a server that has none of these endpoints should not hold up the dialog. */
const PROBE_TIMEOUT_MS = 3_000;

const positiveInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

const field = (body: unknown, key: string): unknown =>
  body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;

interface LimitReader {
  source: string;
  /** Path from the server's root, without the /v1 the API sits under. */
  path: string;
  read(body: unknown): number | undefined;
}

/** Where each kind of server reports how many requests it runs at once. The first one that answers wins. */
const READERS: LimitReader[] = [
  {
    source: "SGLang max_running_requests",
    path: "/get_server_info",
    read: (body) => {
      const states = field(body, "internal_states");
      return (
        positiveInt(field(body, "max_running_requests")) ??
        (Array.isArray(states) ? positiveInt(field(states[0], "max_running_requests")) : undefined)
      );
    },
  },
  { source: "tensorfold max_batch_size", path: "/health", read: (body) => positiveInt(field(body, "max_batch_size")) },
  { source: "llama.cpp total_slots", path: "/props", read: (body) => positiveInt(field(body, "total_slots")) },
  {
    // vLLM answers this only when started with VLLM_SERVER_DEV_MODE=1.
    source: "vLLM max_num_seqs",
    path: "/server_info",
    read: (body) => {
      const match = /max_num_seqs['"]?\s*[=:]\s*(\d+)/.exec(JSON.stringify(field(body, "vllm_config") ?? ""));
      return match ? positiveInt(Number(match[1])) : undefined;
    },
  },
];

async function probe(url: string, apiKey: string, signal?: AbortSignal): Promise<unknown> {
  if (!isSafeHttpUrl(url)) return undefined;
  try {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const res = await fetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The concurrency limit a self-hosted server reports about itself, or null
 * when it reports none. Cloud providers publish no such number.
 */
export async function readAdvertisedLimit(
  conn: { apiHost: string; apiKey: string; provider?: string },
  signal?: AbortSignal,
): Promise<AdvertisedLimit | null> {
  if (conn.provider) return null;
  const root = conn.apiHost.replace(/\/+$/, "").replace(/\/v1$/, "");
  const bodies = await Promise.all(READERS.map((reader) => probe(`${root}${reader.path}`, conn.apiKey, signal)));
  for (const [index, reader] of READERS.entries()) {
    const limit = reader.read(bodies[index]);
    if (limit) return { limit, source: reader.source };
  }
  return null;
}
