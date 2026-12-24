import {
  type CompiledCorrection,
  type CorrectionCounts,
  splitChecked,
  totalCorrections,
} from "../../shared/corrections.js";
import { correctCueText } from "../correction-matcher.js";
import { isAbort } from "./chunk-translator.js";
import { askConnection, checkCorrections } from "./correction-check.js";
import type { TranslationJob } from "./translation-job.js";

type Stage = "source" | "output";

/**
 * Applies one stage's correction rules to every cue: source rules to the text
 * the LLM reads, output rules to the translation that is saved.
 *
 * Source corrections run in memory as well as on disk (the queue rewrites the
 * file first), so a source the queue could not rewrite — read-only, not
 * UTF-8 — is still translated from corrected text. A rewritten file makes
 * this a no-op: the rules are stable, so a second pass finds nothing.
 */
export async function correctCues(job: TranslationJob, stage: Stage): Promise<void> {
  const { opts, subtitle } = job;
  const rules = splitChecked((stage === "source" ? opts.sourceCorrections : opts.outputCorrections) ?? []);
  const field = stage === "source" ? "text" : "translatedText";
  if (rules.plain.length) {
    const counts: CorrectionCounts = {};
    subtitle.rewrite(field, (text) => correctCueText(text, rules.plain, counts).text);
    if (totalCorrections(counts) > 0) opts.onCorrections?.(stage, counts);
  }
  if (rules.checked.length) {
    const fixed = await checkWithTranslator(job, stage, rules.checked, subtitle.texts(field));
    subtitle.rewrite(field, (_, i) => fixed[i]);
  }
}

// "Check with the translator" rules: every match is put to the LLM, and only
// a confirmed one is replaced. A failure keeps the text as it is.
async function checkWithTranslator(
  job: TranslationJob,
  stage: Stage,
  checked: CompiledCorrection[],
  texts: string[],
): Promise<string[]> {
  // Nothing to ask about: no connection is touched, so an offline one cannot fail the job.
  if (!texts.some((text) => totalCorrections(correctCueText(text, checked).counts) > 0)) return texts;
  for (const conn of job.connections) {
    if (job.health.isUnavailable(conn.id)) continue;
    try {
      const result = await job.health.withConnection(conn, () =>
        checkCorrections(
          texts,
          checked,
          askConnection(conn, {
            abortSignal: job.signal,
            requestTimeoutMs: job.opts.requestTimeoutMs,
            onUsage: job.usageFor("check", conn),
          }),
        ),
      );
      job.opts.onCorrectionChecks?.(stage, result);
      return result.texts;
    } catch (error) {
      // An offline or busy connection moves on to the next, as the analysis pass does.
      if (isAbort(error)) throw error;
    }
  }
  // No connection could check: every match is kept as written.
  return texts;
}
