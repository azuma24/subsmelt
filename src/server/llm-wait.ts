import type { WaitCause } from "../shared/dependency-wait.js";
import { getAllSettings } from "./config.js";
import { type ResolvedConnection, resolveConnectionPool } from "./connections.js";
import { isOwnErrorBody, outageMessage, responseWaitCause, transportWaitCause } from "./dependency-unavailable.js";
import { type AskResult, DependencyWait } from "./dependency-wait.js";
import { cloudModelsRequest } from "./model-list.js";
import { connectionModelsUrl } from "./translator/connection-health.js";

const ASK_TIMEOUT_MS = 5_000;

/**
 * Asks one connection for its model list: a local or OpenAI-compatible host at
 * its /models, a cloud provider at its own models endpoint, which bills
 * nothing. Any answer of the host's own counts, a refused key included: the
 * job run on it then says why. A gateway's 502, 503 or 504 does not.
 */
async function askConnection(conn: ResolvedConnection): Promise<AskResult> {
  const cloud = conn.provider ? cloudModelsRequest(conn.provider, conn.apiKey) : null;
  const url = cloud?.url ?? connectionModelsUrl(conn);
  if (!url) return { answered: true };
  const headers = cloud?.headers ?? (conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : undefined);
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
    const text = await res.text().catch(() => "");
    if (responseWaitCause(res.status, isOwnErrorBody(text)) === "proxy")
      return { answered: false, cause: "proxy", error: `${conn.label}: HTTP ${res.status} from a proxy` };
    return { answered: true };
  } catch (error) {
    const cause: WaitCause = transportWaitCause(error) ?? "unreachable";
    return { answered: false, cause, error: `${conn.label}: ${outageMessage(error)}` };
  }
}

/** Any connection that answers ends the wait; with none, the first one's cause is the wait's. */
async function askConnections(): Promise<AskResult> {
  const { pool } = resolveConnectionPool(getAllSettings());
  const results = await Promise.all(pool.map(askConnection));
  return results.find((result) => result.answered) ?? results[0] ?? { answered: true };
}

/** The wait for an LLM connection that the translation queue and Convert batches share. */
export const llmWait = new DependencyWait("llm", askConnections);
