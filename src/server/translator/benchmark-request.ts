import { streamText } from "ai";
import { type CloudProvider, chunkTextRequest, extractUsage, getAi } from "./ai-client.js";
import type { RequestSample } from "./benchmark.js";

/**
 * Ordinary dialogue, five lines: a request this short finishes in a few
 * seconds, so a step measures the server rather than one long reply.
 */
export const BENCHMARK_LINES = [
  "Did you remember to lock the back door?",
  "I'll meet you at the station after work.",
  "We should have left an hour ago.",
  "Nobody told me the meeting was cancelled.",
  "Let's get some coffee before the train leaves.",
];

/** Enough for the five lines; a model that reasons first is cut off here, which still measures its decoding. */
export const BENCHMARK_OUTPUT_TOKENS = 300;

/** About four characters of Latin text make a token; other scripts take about one each. */
export function estimateTokens(text: string): number {
  const ascii = text.replace(/[^\x20-\x7e]/g, "").length;
  return Math.ceil(ascii / 4) + (text.length - ascii);
}

export interface BenchmarkConnection {
  apiKey: string;
  apiHost: string;
  model: string;
  provider?: CloudProvider;
  temperature: number;
}

/**
 * One benchmark request: the five lines in the plain-text chunk request the
 * translator sends, streamed so a request cut off by the step's budget still
 * reports the tokens it produced. Tokens come from the server's usage, or are
 * estimated from the streamed text when it reports none.
 */
export function createBenchmarkRequest(conn: BenchmarkConnection, systemPrompt: string) {
  const model = getAi(conn)(conn.model);
  return async (signal: AbortSignal): Promise<RequestSample> => {
    const started = performance.now();
    let estimated = 0;
    const cutOff = (): RequestSample => ({
      outputTokens: estimated,
      estimated: true,
      latencyMs: performance.now() - started,
      finished: false,
    });
    const result = streamText({
      model,
      temperature: conn.temperature,
      maxOutputTokens: BENCHMARK_OUTPUT_TOKENS,
      ...chunkTextRequest(systemPrompt, BENCHMARK_LINES),
      maxRetries: 0,
      abortSignal: signal,
      onError: () => {},
    });
    try {
      for await (const part of result.stream) {
        if (part.type === "text-delta" || part.type === "reasoning-delta") estimated += estimateTokens(part.text);
        else if (part.type === "abort") return cutOff();
        else if (part.type === "error") throw part.error;
      }
      const usage = extractUsage(await result.finalStep);
      return {
        outputTokens: usage?.outputTokens ?? estimated,
        estimated: !usage,
        latencyMs: performance.now() - started,
        finished: true,
      };
    } catch (error) {
      if (signal.aborted) return cutOff();
      throw error;
    }
  };
}
