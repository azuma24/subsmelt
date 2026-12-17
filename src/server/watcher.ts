import { getSetting, setSettings } from "./config.js";
import { scanAndEnqueue } from "./library-scan.js";
import { logger } from "./logger.js";
import { errorMessage } from "./errors.js";
import { broadcast } from "./sse.js";
import type { WatcherStatus } from "../shared/watcher.js";

// The cadence a watcher started with no interval set polls at.
const DEFAULT_POLL_MINUTES = 30;

let poll: {
  timer: ReturnType<typeof setInterval>;
  minutes: number;
  controller: AbortController;
  nextAt: number;
} | null = null;
let pollInProgress = false;

export function getWatcherStatus(): WatcherStatus {
  const pollIntervalMinutes = poll?.minutes ?? 0;
  return {
    running: pollIntervalMinutes > 0,
    pollIntervalMinutes,
    nextScanAt: poll ? new Date(poll.nextAt).toISOString() : null,
  };
}

async function scan(signal: AbortSignal): Promise<void> {
  try {
    await scanAndEnqueue("poll", signal);
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) logger.error("scan", `Polling scan error: ${errorMessage(error)}`);
  }
}

function syncPoll(minutes: number): void {
  if ((poll?.minutes ?? 0) === minutes) return;
  if (poll) {
    clearInterval(poll.timer);
    poll.controller.abort();
    poll = null;
  }
  if (minutes > 0) {
    const controller = new AbortController();
    const intervalMs = minutes * 60_000;
    const timer = setInterval(() => {
      if (poll) poll.nextAt = Date.now() + intervalMs;
      if (pollInProgress) return;
      pollInProgress = true;
      void scan(controller.signal).finally(() => {
        pollInProgress = false;
      });
    }, intervalMs);
    poll = { timer, minutes, controller, nextAt: Date.now() + intervalMs };
    logger.info("system", `Watcher polling every ${minutes} minutes`);
  }
  broadcast("watcher:status", getWatcherStatus());
}

function configuredPollInterval(): number {
  const minutes = Number(getSetting("auto_scan_interval"));
  return Number.isInteger(minutes) && minutes > 0 && minutes <= 10080 ? minutes : 0;
}

/** Polls on the configured interval unless the watcher is paused. */
export function syncWatcher(): void {
  syncPoll(getSetting("watcher_paused") !== "1" ? configuredPollInterval() : 0);
}

export function setWatcherEnabled(enabled: boolean): WatcherStatus {
  const seedInterval = enabled && configuredPollInterval() === 0;
  setSettings({
    watcher_paused: enabled ? "0" : "1",
    ...(seedInterval ? { auto_scan_interval: String(DEFAULT_POLL_MINUTES) } : {}),
  });
  if (seedInterval)
    logger.info(
      "system",
      `No polling interval was set and file change events were removed, so the watcher polls every ${DEFAULT_POLL_MINUTES} minutes`,
    );
  syncWatcher();
  return getWatcherStatus();
}
