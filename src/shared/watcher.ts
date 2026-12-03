export interface WatcherStatus {
  enabled: boolean;
  running: boolean;
  fileEvents: "off" | "starting" | "watching" | "unavailable";
  pollIntervalMinutes: number;
  /** When the next scheduled scan runs, or null when scans are not scheduled. */
  nextScanAt: string | null;
}
