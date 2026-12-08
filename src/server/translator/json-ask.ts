import type { ResolvedConnection } from "../connections.js";
import type { TokenUsage } from "./ai-client.js";
import { isAbort } from "./chunk-translator.js";
import type { ConnectionHealth } from "./connection-health.js";
import { askConnection } from "./correction-check.js";
import { throwWhenEveryConnectionIsDown } from "./translation-job.js";

export interface AskLlm {
  readonly connections: ResolvedConnection[];
  readonly health: ConnectionHealth;
  readonly signal: AbortSignal;
  readonly requestTimeoutMs?: number;
  idleFirst(order: ResolvedConnection[]): ResolvedConnection[];
  onUsage(conn: ResolvedConnection, usage: TokenUsage): void;
  onConnectionError(conn: ResolvedConnection, error: unknown): void;
}

export type JsonAsk = (prompt: string, temperature: number) => Promise<string | null>;

export interface JsonRequest {
  system: string;
  maxOutputTokens: number;
}

export function createJsonAsk(llm: AskLlm, request: JsonRequest): JsonAsk {
  let failure: unknown;
  return async (prompt, temperature) => {
    for (const conn of llm.idleFirst(llm.health.live(llm.connections))) {
      if (llm.health.isUnavailable(conn.id)) continue;
      try {
        const ask = askConnection(conn, {
          abortSignal: llm.signal,
          requestTimeoutMs: llm.requestTimeoutMs,
          onUsage: (usage) => llm.onUsage(conn, usage),
          system: request.system,
          temperature,
          maxOutputTokens: request.maxOutputTokens,
        });
        const reply = await llm.health.withConnection(conn, () => ask(prompt), llm.signal);
        llm.health.noteSuccess(conn);
        return reply;
      } catch (error) {
        if (isAbort(error)) throw error;
        llm.health.noteFailure(conn, error);
        llm.onConnectionError(conn, error);
        failure = error;
      }
    }
    if (failure) throwWhenEveryConnectionIsDown(llm, failure);
    return null;
  };
}
