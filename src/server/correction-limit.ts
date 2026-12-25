import vm from "node:vm";
import type { CompiledCorrection } from "../shared/corrections.js";
import { logger } from "./logger.js";

/**
 * A regular expression such as `(a+)+$` can need hours on one ordinary line,
 * and JavaScript cannot stop it: the whole server would wait. Only a `vm` time
 * limit interrupts it, so a rule list with a regular expression runs inside
 * one. Real rules need milliseconds for a file.
 */
export const CORRECTION_LIMIT = { ms: 5_000 };

export class SlowCorrectionError extends Error {
  /** `item` is null when the time was not measured rule by rule. */
  constructor(readonly item: CompiledCorrection | null) {
    const which = item ? `The regular expression "${item.rule.find}"` : "A regular expression in these corrections";
    super(`${which} takes too long on some text. Simplify it, for example by removing a repeat inside a repeat.`);
    this.name = "SlowCorrectionError";
  }
}

const script = new vm.Script("work()");
const sandbox = vm.createContext({}) as { work?: () => void };

/** Runs `work`, which only computes, and throws SlowCorrectionError once it takes longer than the limit. */
export function withinCorrectionLimit<T>(work: () => T): T {
  let result: { value: T } | undefined;
  sandbox.work = () => {
    result = { value: work() };
  };
  try {
    script.runInContext(sandbox, { timeout: CORRECTION_LIMIT.ms });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new SlowCorrectionError(null);
    throw error;
  } finally {
    sandbox.work = undefined;
  }
  return result!.value;
}

/** The time each rule of the limited run has taken so far; null outside one. */
let run: { spent: Map<CompiledCorrection, number>; current?: CompiledCorrection; since: number } | null = null;

/** Told before each rule runs, and with undefined after the last. */
export function correctionStarts(item: CompiledCorrection | undefined): void {
  if (!run) return;
  const now = performance.now();
  if (run.current) run.spent.set(run.current, (run.spent.get(run.current) ?? 0) + now - run.since);
  run.current = item;
  run.since = now;
}

/** The slowest regular expression of the run, when such rules took most of its time; else the file is only large. */
function slowestExpression(): CompiledCorrection | null {
  correctionStarts(undefined);
  const expressions = [...(run?.spent ?? [])].filter(([{ rule }]) => rule.match === "regex");
  const total = expressions.reduce((sum, [, ms]) => sum + ms, 0);
  if (total < CORRECTION_LIMIT.ms / 2) return null;
  return expressions.reduce((slowest, next) => (next[1] > slowest[1] ? next : slowest))[0];
}

// Expressions that reached the limit. They are not tried again until the server restarts or the rule changes.
const tooSlow = new Set<string>();
const expressionOf = ({ pattern }: CompiledCorrection): string => `${pattern.flags}:${pattern.source}`;

/** The error of the first rule known to take too long, or null. */
export function knownSlowCorrection(rules: readonly CompiledCorrection[]): SlowCorrectionError | null {
  const slow = rules.find((item) => tooSlow.has(expressionOf(item)));
  return slow ? new SlowCorrectionError(slow) : null;
}

/**
 * Runs `work`, which puts `rules` to text through correctCueText or
 * correctionStarts, and throws SlowCorrectionError for a rule that takes too long.
 */
export function withCorrectionLimit<T>(rules: readonly CompiledCorrection[], work: () => T): T {
  if (!rules.some(({ rule }) => rule.match === "regex")) return work();
  const known = knownSlowCorrection(rules);
  if (known) throw known;
  run = { spent: new Map(), since: 0 };
  try {
    return withinCorrectionLimit(work);
  } catch (error) {
    if (!(error instanceof SlowCorrectionError)) throw error;
    const slow = slowestExpression();
    if (!slow) return work();
    tooSlow.add(expressionOf(slow));
    const reason = new SlowCorrectionError(slow);
    logger.warn("system", `${reason.message} The rule is skipped until it changes or SubSmelt restarts.`, undefined, {
      stage: "corrections",
    });
    throw reason;
  } finally {
    run = null;
  }
}

/** Runs `work` with the rules that are fast enough: a bad rule costs that rule, not the translation. */
export function withoutSlowRules<T>(
  rules: readonly CompiledCorrection[],
  work: (usable: readonly CompiledCorrection[]) => T,
): T {
  for (let usable = rules; ; ) {
    try {
      return work(usable);
    } catch (error) {
      if (!(error instanceof SlowCorrectionError) || !error.item) throw error;
      usable = usable.filter((item) => item !== error.item);
    }
  }
}
