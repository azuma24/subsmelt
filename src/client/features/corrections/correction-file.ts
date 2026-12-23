import {
  correctionRuleSetsIssues,
  parseCorrectionRuleSets,
  type CorrectionIssue,
  type CorrectionRuleSet,
} from "../../../shared/corrections";
import { sameJson } from "../../lib/list-merge";

export function correctionFile(lists: CorrectionRuleSet[]): string {
  return `${JSON.stringify(lists, null, 2)}\n`;
}

type ImportResult =
  | { additions: CorrectionRuleSet[] }
  | { error: "importInvalid" | "importConflict" | "importDuplicate" }
  | { issue: CorrectionIssue };

export function readCorrectionFile(text: string, current: CorrectionRuleSet[]): ImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: "importInvalid" };
  }
  const lists = parseCorrectionRuleSets(text);
  // The settings reader tolerates damaged entries. Import must never drop a rule
  // or widen its scope by silently discarding a language or file exception.
  if (!lists.length || !sameJson(raw, lists)) return { error: "importInvalid" };

  const existing = new Map(current.map((list) => [list.id, list]));
  const listIds = new Set<string>();
  const ruleIds = new Set(current.flatMap((list) => list.rules.map((rule) => rule.id)));
  const additions: CorrectionRuleSet[] = [];
  for (const list of lists) {
    if (listIds.has(list.id)) return { error: "importInvalid" };
    listIds.add(list.id);
    const previous = existing.get(list.id);
    if (previous) {
      if (!sameJson(previous, list)) return { error: "importConflict" };
      continue;
    }
    for (const rule of list.rules) {
      if (rule.id in Object.prototype) return { error: "importInvalid" };
      if (ruleIds.has(rule.id)) return { error: "importConflict" };
      ruleIds.add(rule.id);
    }
    additions.push(list);
  }
  if (!additions.length) return { error: "importDuplicate" };
  const [issue] = correctionRuleSetsIssues(JSON.stringify([...current, ...additions]));
  return issue ? { issue } : { additions };
}
