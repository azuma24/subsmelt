import path from "node:path";
import type { JobRow } from "../db.js";
import type { ResolvedConnection } from "../connections.js";
import { cleanMediaTitle, ensureTranslatedTitle, getTitle, loadTitleSidecar } from "../translator/title-sidecar.js";
import { translateSingle } from "../translator/ai-client.js";
import type { UsageEvent } from "../translator/engine.js";
import { stripLangSuffix } from "../output-names.js";
import { logger } from "../logger.js";
import { errorMessage } from "../errors.js";

/** Media base stem for the title sidecar: video stem, else srt stem minus language suffix. */
export function titleBaseForJob(job: JobRow): string {
  if (job.video_path) return path.basename(job.video_path, path.extname(job.video_path));
  return stripLangSuffix(path.basename(job.srt_path, path.extname(job.srt_path)));
}

/** The translated title saved beside the job's output in its language, or null when none is. */
export function savedJobTitle(job: JobRow, langCode: string): string | null {
  return getTitle(loadTitleSidecar(path.dirname(job.output_path)), titleBaseForJob(job), langCode) ?? null;
}

// Dedicated system prompt for translating a short media title — the subtitle
// prompt template assumes cue-by-cue input and produces noisy output for a
// single title string.
const titleTranslationPrompt = (lang: string) =>
  `Translate the following movie or series title into ${lang}. Return only the translated title, nothing else.`;

export interface TitleTranslationOptions {
  langCode: string;
  targetLang: string;
  connection: ResolvedConnection;
  temperature: number;
  disableToolCalls: boolean;
  requestTimeoutMs: number;
  /** Re-translate even when the sidecar already holds a title (a forced job). */
  force?: boolean;
  abortSignal?: AbortSignal;
  onUsage?: (usage: UsageEvent) => void;
}

/**
 * Writes the job's translated title into its folder's sidecar, calling the LLM
 * only when the sidecar holds none (or `force`), and returns it. Never throws:
 * the title is a nicety beside the subtitle, so a failure is logged, the job
 * stands, and the answer is null.
 */
export async function writeJobTitle(
  job: JobRow,
  what: "Title sidecar" | "Title repair" | "Preview title",
  opts: TitleTranslationOptions,
): Promise<string | null> {
  const base = titleBaseForJob(job);
  const { onUsage } = opts;
  try {
    const title = await ensureTranslatedTitle({
      outputDir: path.dirname(job.output_path),
      base,
      langCode: opts.langCode,
      force: opts.force,
      translate: (text) =>
        translateSingle(text, {
          apiKey: opts.connection.apiKey || "",
          apiHost: opts.connection.apiHost,
          model: opts.connection.model || "",
          provider: opts.connection.provider,
          systemPrompt: titleTranslationPrompt(opts.targetLang || "English"),
          temperature: opts.connection.temperature ?? opts.temperature,
          disableToolCalls: opts.disableToolCalls,
          requestTimeoutMs: opts.requestTimeoutMs,
          abortSignal: opts.abortSignal,
          onUsage: onUsage && ((u) => onUsage({ ...u, kind: "title", connection: opts.connection })),
        }),
    });
    if (title !== cleanMediaTitle(base)) {
      logger.info(
        "translate",
        `Translated title (${opts.langCode}): ${title} — ${path.basename(job.srt_path)}`,
        job.id,
        { stage: "title_sidecar", title, langCode: opts.langCode },
      );
    }
    return title;
  } catch (error) {
    logger.warn("queue", `${what} failed (non-fatal): ${errorMessage(error) || error}`, job.id, {
      stage: "title_sidecar",
    });
    return null;
  }
}
