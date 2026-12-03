import type { WatcherStatus } from "../../shared/watcher";

export function watcherLabelKey(status: WatcherStatus | undefined, unreachable: boolean) {
  if (unreachable || (status?.fileEvents === "unavailable" && !status.running)) return "app.watcherUnavailable";
  if (!status) return "common.loading";
  if (status.running) return "app.watcherActive";
  if (status.fileEvents === "starting") return "app.watcherStarting";
  return "app.watcherInactive";
}

/**
 * Milliseconds until the next scheduled scan, or null when none is scheduled.
 * Scans keep their cadence, so a reported time that has passed rolls forward
 * by whole intervals instead of reading as overdue.
 */
export function msUntilNextScan(status: WatcherStatus | undefined, now: number): number | null {
  if (!status?.nextScanAt || status.pollIntervalMinutes <= 0) return null;
  const next = Date.parse(status.nextScanAt);
  if (Number.isNaN(next)) return null;
  if (next > now) return next - now;
  const interval = status.pollIntervalMinutes * 60_000;
  return interval - ((now - next) % interval);
}
