import type { Express, Response } from "express";
import { getAllSettings } from "../config.js";
import { DEFAULT_LOCAL_ENDPOINT, DEFAULT_TEMPERATURE } from "../../shared/llm.js";
import { testConnection } from "../translator/engine.js";
import {
  connectionTemperatureOf,
  effectiveCutOffRetryEffort,
  parseConnections,
  resolveConnectionPool,
  resolveRequestApiKey,
  type RequestedConnection,
} from "../connections.js";
import type { CloudProvider } from "../translator/ai-client.js";
import { logger } from "../logger.js";
import { outboundRequestGuard } from "../cross-site-guard.js";
import { listModels, type ModelList } from "../model-list.js";

/** The body of a test or benchmark request: a connection card's fields, or none for the active connection. */
export interface ConnectionRequestBody {
  provider?: string;
  apiKey?: string;
  model?: string;
  endpoint?: string;
  connectionId?: string;
  cutOffRetryEffort?: string;
  temperature?: unknown;
}

/**
 * The connection a test or benchmark request names. A body with connection
 * fields (a card that may not be saved yet) is used as sent, borrowing the
 * saved key per {@link resolveRequestApiKey}; an empty body means the active
 * connection.
 */
export function requestedConnection(raw: unknown): { conn: RequestedConnection; connectionId?: string } {
  const settings = getAllSettings();
  const body = (raw || {}) as ConnectionRequestBody;

  if (body.provider !== undefined || body.apiKey !== undefined || body.model !== undefined) {
    const provider = body.provider && body.provider !== "local" ? (body.provider as CloudProvider) : undefined;
    const apiHost = body.endpoint || DEFAULT_LOCAL_ENDPOINT;
    const apiKey = resolveRequestApiKey(
      { apiKey: body.apiKey, connectionId: body.connectionId, provider: provider ?? "local", endpoint: apiHost },
      parseConnections(settings),
    );
    return {
      connectionId: typeof body.connectionId === "string" ? body.connectionId : undefined,
      conn: {
        apiKey: apiKey || "",
        apiHost,
        model: body.model || "",
        provider,
        cutOffRetryEffort: effectiveCutOffRetryEffort(provider ?? "local", body.cutOffRetryEffort),
        temperature: connectionTemperatureOf(body.temperature) ?? DEFAULT_TEMPERATURE,
      },
    };
  }
  const { pool } = resolveConnectionPool(settings);
  const primary = pool[0];
  if (!primary) {
    return {
      conn: { apiKey: "", apiHost: DEFAULT_LOCAL_ENDPOINT, model: "", temperature: DEFAULT_TEMPERATURE },
    };
  }
  return {
    connectionId: primary.id,
    conn: {
      apiKey: primary.apiKey,
      apiHost: primary.apiHost,
      model: primary.model,
      provider: primary.provider,
      cutOffRetryEffort: primary.cutOffRetryEffort,
      temperature: primary.temperature ?? DEFAULT_TEMPERATURE,
    },
  };
}

export function registerModelsRoutes(app: Express): void {
  // POST is the preferred path: the API key travels in the request body, never in
  // the URL/query string (which can leak via logs, proxies, Referer headers).
  app.post("/api/models", async (req, res) => {
    const body = (req.body || {}) as { provider?: string; key?: string; endpoint?: string; connectionId?: string };
    const result = await listModels(
      body.provider || "local",
      body.key || "",
      body.endpoint || "",
      body.connectionId || "",
    );
    sendModelList(res, result);
  });

  // GET retained for backward-compat. The key may still arrive via query string
  // here; it is used only as an outbound auth header and is never logged.
  app.get("/api/models", outboundRequestGuard, async (req, res) => {
    const result = await listModels(
      (req.query.provider as string) || "local",
      (req.query.key as string) || "",
      (req.query.endpoint as string) || "",
      (req.query.connectionId as string) || "",
    );
    sendModelList(res, result);
  });

  // ======== Test Connection ========
  app.post("/api/test-connection", async (req, res) => {
    const { conn } = requestedConnection(req.body);
    const result = await testConnection(conn);
    if (result.ok) logger.info("system", `Connection test passed: ${result.message}`);
    else logger.error("system", `Connection test failed: ${result.message}`);
    res.json(result);
  });
}

function sendModelList(res: Response, list: ModelList): void {
  switch (list.kind) {
    case "listed":
      res.json({ models: list.models, provider: list.provider });
      return;
    case "unusable":
      res.status(400).json({ error: list.error });
      return;
    case "rejected":
      res.status(list.upstreamStatus).json({ error: list.error });
      return;
    case "failed":
      res.status(500).json({ error: list.error });
  }
}
