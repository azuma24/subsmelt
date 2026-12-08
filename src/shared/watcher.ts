export interface WatcherStatus {
  running: boolean;
  pollIntervalMinutes: number;
  /** When the next scheduled scan runs, or null when scans are not scheduled. */
  nextScanAt: string | null;
}
