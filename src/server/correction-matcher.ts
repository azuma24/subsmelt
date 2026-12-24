import {
  type CompiledCorrection,
  type CorrectionCounts,
  type CorrectionMatcher,
  correctCueText as applyRules,
} from "../shared/corrections.js";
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

export function correctCueText(text: string, rules: readonly CompiledCorrection[], counts?: CorrectionCounts) {
  return applyRules(text, rules, counts, matcherFor(rules));
}
