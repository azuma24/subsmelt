import {
  type CompiledCorrection,
  type CorrectionCounts,
  type CorrectionMatcher,
  correctCueText as applyRules,
} from "../shared/corrections.js";
import { correctionStarts, withCorrectionLimit, withoutSlowRules } from "./correction-limit.js";
import { native } from "./native.js";

// A compiled rule list is shared across cues and validation passes. Release
// the index with the list, including when a job or a folder scan finishes.
const MIN_INDEXED_RULES = 32;
const matchers = new WeakMap<readonly CompiledCorrection[], CorrectionMatcher | null>();

function matcherFor(rules: readonly CompiledCorrection[]): CorrectionMatcher | undefined {
  // For short lists, String.includes is cheaper than crossing into the addon.
  if (!native || rules.length < MIN_INDEXED_RULES) return;
  const cached = matchers.get(rules);
  if (cached !== undefined) return cached ?? undefined;
  const patterns = rules.map(({ rule }) => (rule.caseSensitive && rule.match !== "regex" ? rule.find : ""));
  let matcher: CorrectionMatcher | null = null;
  if (patterns.filter(Boolean).length >= MIN_INDEXED_RULES) {
    try {
      matcher = new native.CorrectionMatcher(patterns);
    } catch {
      // A list too large to index can still run rule by rule.
    }
  }
  matchers.set(rules, matcher);
  return matcher ?? undefined;
}

/** Corrects one cue. Callers run it inside withCorrectionLimit, or use correctTexts, which does. */
export function correctCueText(text: string, rules: readonly CompiledCorrection[], counts?: CorrectionCounts) {
  const matcher = matcherFor(rules);
  return applyRules(text, rules, counts, {
    nextIndex(plain, start) {
      const next = matcher ? matcher.nextIndex(plain, start) : start;
      correctionStarts(rules[next]);
      return next;
    },
  });
}

export interface CorrectedTexts {
  texts: string[];
  counts: CorrectionCounts;
  /** The rules that ran: all of them but the ones that take too long. */
  rules: readonly CompiledCorrection[];
}

/** Corrects each text, leaving out a rule that takes too long. */
export function correctTexts(texts: readonly string[], rules: readonly CompiledCorrection[]): CorrectedTexts {
  return withoutSlowRules(rules, (usable) =>
    withCorrectionLimit(usable, () => {
      const counts: CorrectionCounts = {};
      return { texts: texts.map((text) => correctCueText(text, usable, counts).text), counts, rules: usable };
    }),
  );
}
