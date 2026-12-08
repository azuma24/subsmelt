import {
  DEPENDENCY_NOTICE_AFTER_MS,
  type Dependency,
  type DependencyWaitStatus,
  type WaitCause,
  type WaitingEngine,
} from "../shared/dependency-wait.js";
import { dependencyRetryDelayMs, type DependencyUnavailableError, outageMessage } from "./dependency-unavailable.js";
import { errorMessage } from "./errors.js";
import { logTextRedactor } from "./log-redaction.js";
import { logger } from "./logger.js";
import { broadcast } from "./sse.js";

/** An engine's work that waits for a dependency. */
export interface Waiter {
  engine: WaitingEngine;
  /** False once none of the engine's work is left to wait for the dependency. */
  hasWork(): boolean;
  /** The dependency answers again: pick the work up. */
  resume(): void;
}

/** What one ask found: an answer, or why there was none. */
export type AskResult = { answered: true } | { answered: false; cause: WaitCause; error: string };

const AWAY: Record<Dependency, string> = {
  whisper: "The Whisper backend cannot be reached",
  llm: "No LLM connection can be reached",
};
const BACK: Record<Dependency, string> = {
  whisper: "The Whisper backend answers again; the waiting work continues",
  llm: "An LLM connection answers again; the waiting work continues",
};
const NOTHING_LEFT: Record<Dependency, string> = {
  whisper: "No work is left waiting for the Whisper backend; the wait ends",
  llm: "No work is left waiting for an LLM connection; the wait ends",
};
const CAUSE_TEXT: Record<WaitCause, string> = {
  refused: "connection refused: the service is off or the port is wrong",
  unreachable: "the host cannot be reached",
  dns: "the host name does not resolve",
  timeout: "no answer in time",
  proxy: "a proxy answered for it with a gateway error",
  tls: "the secure connection failed: check the certificate and the address scheme",
  auth: "it refused the token or key",
  lost: "the connection broke during the work",
  busy: "it is busy with another transcription",
};

/** A wait that starts this soon after the last one ended continues it: the dependency that answered went away again before the work could use it. */
const CARRY_MS = dependencyRetryDelayMs(Number.POSITIVE_INFINITY);

interface Episode {
  since: number;
  failedAsks: number;
  cause: WaitCause;
  lastError: string;
  noticeAt: number | null;
}

interface ActiveWait extends Episode {
  waiters: Map<WaitingEngine, Waiter>;
  /** The next ask, or undefined while the dependency is being asked. */
  timer: ReturnType<typeof setTimeout> | undefined;
  nextTryAt: number | null;
}

/**
 * The one wait for a dependency that every engine's work shares. Work that
 * found the dependency away enters it; the wait asks the dependency after 1,
 * 2, 5, then every 10 minutes, and resumes every waiter once it answers. An
 * outage that lasts DEPENDENCY_NOTICE_AFTER_MS notifies once, whatever its
 * causes were, with the latest one.
 */
export class DependencyWait {
  private active: ActiveWait | null = null;
  private lastEnd: (Episode & { endedAt: number }) | null = null;

  constructor(
    readonly dependency: Dependency,
    private readonly ask: () => Promise<AskResult>,
  ) {}

  private get category() {
    return this.dependency === "llm" ? "queue" : "system";
  }

  /**
   * `waiter`'s work found the dependency away: starts the wait with the
   * error's cause, or joins the one under way, whose cause only its own asks
   * change.
   */
  enter(waiter: Waiter, error: DependencyUnavailableError): void {
    if (this.join(waiter)) return;
    const now = Date.now();
    const lastError = logTextRedactor()(outageMessage(error));
    const carried = this.lastEnd && now - this.lastEnd.endedAt < CARRY_MS ? this.lastEnd : null;
    this.active = {
      since: carried?.since ?? now,
      failedAsks: carried ? carried.failedAsks + 1 : 0,
      cause: error.waitCause,
      lastError,
      noticeAt: carried?.noticeAt ?? null,
      waiters: new Map([[waiter.engine, waiter]]),
      timer: undefined,
      nextTryAt: null,
    };
    this.lastEnd = null;
    logger.warn(
      this.category,
      `${AWAY[this.dependency]} (${CAUSE_TEXT[error.waitCause]}: ${lastError}); ${waiter.engine} waits and continues once it answers`,
    );
    // A dependency that answers its asks but fails the work goes on as one wait, so its notice still comes.
    this.noticeOnce(this.active);
    this.scheduleAsk();
  }

  /** Adds `waiter` to a wait under way, so its work waits without first failing on the dependency. False with no wait. */
  join(waiter: Waiter): boolean {
    if (!this.active) return false;
    this.active.waiters.set(waiter.engine, waiter);
    broadcast("dependency:wait", { dependency: this.dependency });
    return true;
  }

  /** The engine's work no longer waits, after a Stop. The wait ends once no waiter is left. */
  leave(engine: WaitingEngine): void {
    const wait = this.active;
    if (!wait?.waiters.delete(engine) || wait.waiters.size > 0) return;
    this.end(NOTHING_LEFT[this.dependency], false);
  }

  isWaiting(engine?: WaitingEngine): boolean {
    return engine ? Boolean(this.active?.waiters.has(engine)) : this.active !== null;
  }

  /** A new start, which may follow a fix: ask now instead of after the delay, which stays as it was. An ask under way answers within seconds. */
  askNow(): Promise<void> {
    if (!this.active?.timer) return Promise.resolve();
    clearTimeout(this.active.timer);
    return this.askOnce(false);
  }

  /** The work made progress before it lost the dependency, so the next wait starts again at the first delay. */
  forgetBackoff(): void {
    this.lastEnd = null;
  }

  status(): DependencyWaitStatus | null {
    const wait = this.active;
    if (!wait) return null;
    return {
      dependency: this.dependency,
      engines: [...wait.waiters.keys()].sort(),
      since: wait.since,
      nextTryAt: wait.nextTryAt,
      cause: wait.cause,
      lastError: wait.lastError,
      noticeAt: wait.noticeAt,
    };
  }

  private noteCause(cause: WaitCause, lastError: string): void {
    const wait = this.active;
    if (!wait) return;
    if (cause !== wait.cause) {
      logger.warn(this.category, `${AWAY[this.dependency]}, now because ${CAUSE_TEXT[cause]}: ${lastError}`);
      wait.cause = cause;
    }
    wait.lastError = lastError;
    broadcast("dependency:wait", { dependency: this.dependency });
  }

  private scheduleAsk(): void {
    const wait = this.active;
    if (!wait) return;
    const delay = dependencyRetryDelayMs(wait.failedAsks);
    wait.nextTryAt = Date.now() + delay;
    wait.timer = setTimeout(() => void this.askOnce(), delay);
    broadcast("dependency:wait", { dependency: this.dependency });
  }

  private async askOnce(timed = true): Promise<void> {
    const wait = this.active;
    if (!wait) return;
    wait.timer = undefined;
    wait.nextTryAt = null;
    broadcast("dependency:wait", { dependency: this.dependency });
    for (const [engine, waiter] of wait.waiters) if (!this.stillWaits(waiter)) wait.waiters.delete(engine);
    if (wait.waiters.size === 0) {
      this.end(NOTHING_LEFT[this.dependency], false);
      return;
    }
    let result: AskResult;
    try {
      result = await this.ask();
    } catch (error) {
      result = { answered: false, cause: wait.cause, error: errorMessage(error) };
    }
    // A Stop ended the wait while the dependency was asked.
    if (this.active !== wait) return;
    if (result.answered) {
      const waiters = [...wait.waiters.values()];
      this.end(BACK[this.dependency], true);
      for (const waiter of waiters) this.resume(waiter);
      return;
    }
    if (timed) wait.failedAsks += 1;
    this.noteCause(result.cause, logTextRedactor()(result.error));
    this.noticeOnce(wait);
    this.scheduleAsk();
  }

  /** A waiter whose check fails keeps waiting: the next ask looks again. */
  private stillWaits(waiter: Waiter): boolean {
    try {
      return waiter.hasWork();
    } catch (error) {
      logger.error(this.category, `Could not check the ${waiter.engine} work that waits: ${errorMessage(error)}`);
      return true;
    }
  }

  private resume(waiter: Waiter): void {
    try {
      waiter.resume();
    } catch (error) {
      logger.error(this.category, `Could not resume the ${waiter.engine} work that waited: ${errorMessage(error)}`);
    }
  }

  private noticeOnce(wait: ActiveWait): void {
    const now = Date.now();
    // A busy backend answers every ask, so it is not away and gets no notice.
    if (wait.cause === "busy" || wait.noticeAt !== null || now - wait.since < DEPENDENCY_NOTICE_AFTER_MS) return;
    wait.noticeAt = now;
    const minutes = Math.round((now - wait.since) / 60_000);
    logger.error(
      this.category,
      `${AWAY[this.dependency]} for ${minutes} minutes because ${CAUSE_TEXT[wait.cause]}: ${wait.lastError}. Check its address and token in Settings.`,
    );
  }

  /** Ends the wait. One the dependency's answer ended carries on if the dependency goes away again soon. */
  private end(message: string, answered: boolean): void {
    const wait = this.active;
    if (!wait) return;
    clearTimeout(wait.timer);
    this.active = null;
    const { since, failedAsks, cause, lastError, noticeAt } = wait;
    this.lastEnd = answered ? { since, failedAsks, cause, lastError, noticeAt, endedAt: Date.now() } : null;
    logger.info(this.category, message);
    broadcast("dependency:wait", { dependency: this.dependency });
  }
}
