import type { ResolvedConnection } from "../connections.js";
import type { TypedSettings } from "../settings-schema.js";
import { DEFAULT_TEMPERATURE } from "../../shared/llm.js";
import { type ModelContextInfo, planJobContext } from "./context-probe.js";
import type { TranslateFileOptions } from "./engine.js";

/** Subtitle lines sent per request. A property, so tests can send a few cues as several chunks. */
export const CHUNK = { size: 20 };
/**
 * Lines sampled for the analysis pass. It runs before any chunk, so a larger
 * sample means a longer wait at 0%, however large the model's window is.
 */
export const ANALYSIS_MAX_LINES = 500;

/** The translateFile options every caller derives the same way from settings. */
export type PlannedOptions = Required<
  Pick<
    TranslateFileOptions,
    | "connections"
    | "chunkSize"
    | "contextSize"
    | "parallelChunks"
    | "parallelByConnection"
    | "analysisLinesByConnection"
    | "requestTimeoutMs"
    | "temperature"
    | "additional"
    | "disableToolCalls"
    | "refinePass"
  >
>;

export interface TranslationPlan {
  /** Spread into translateFile; the caller adds the file, languages and callbacks. */
  options: PlannedOptions;
  /** What the context probe found for each connection, by id. */
  contexts: ReadonlyMap<string, ModelContextInfo>;
  /** The global parallel_chunks as configured, before any connection's own value or window changed it. */
  configuredParallel: number;
}

/**
 * Turns settings and a connection pool into translateFile options. Probes each
 * connection's context window (LM Studio only), so parallel chunks fit the
 * primary and each connection's analysis fits its own window.
 */
export async function planTranslation(
  connections: ResolvedConnection[],
  settings: TypedSettings,
  abortSignal?: AbortSignal,
): Promise<TranslationPlan> {
  if (connections.length === 0) throw new Error("No usable LLM connection configured");
  const configuredParallel = settings.parallel_chunks;
  const probed = await planJobContext(connections, { chunkSize: CHUNK.size, configuredParallel, abortSignal });
  return {
    options: {
      connections,
      chunkSize: CHUNK.size,
      contextSize: settings.context_window,
      parallelChunks: probed.parallelChunks,
      parallelByConnection: probed.parallelByConnection,
      analysisLinesByConnection: new Map(
        [...probed.byConnection].map(([id, info]) => [id, Math.min(info.recommendedAnalysisLines, ANALYSIS_MAX_LINES)]),
      ),
      requestTimeoutMs: settings.request_timeout_s * 1000,
      temperature: DEFAULT_TEMPERATURE,
      additional: "",
      disableToolCalls: true,
      refinePass: settings.refine_pass,
    },
    contexts: probed.byConnection,
    configuredParallel,
  };
}
