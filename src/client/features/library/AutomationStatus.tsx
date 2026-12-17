import { Link } from "react-router-dom";
import type { WatcherStatus } from "../../../shared/watcher";
import { useWatcherStatusQuery } from "../../hooks";
import { useTranslation, type TFunction } from "../../i18n";
import { useNow } from "../../lib/use-now";
import { msUntilNextScan } from "../../lib/watcher-status";
import { formatEta } from "./eta";

// The countdown is shown in minutes, so a half-minute tick keeps it honest.
export const COUNTDOWN_TICK_MS = 30_000;
const SOON_MS = 60_000;
export const AUTOMATION_SETTINGS_HREF = "/settings?section=sources";

/** True while SubSmelt scans on its own on a schedule. */
export function useScansOnItsOwn(): boolean {
  return useWatcherStatusQuery().data?.running === true;
}

export function automationParts(watcher: WatcherStatus, now: number, t: TFunction): string[] {
  const parts: string[] = [];
  const wait = msUntilNextScan(watcher, now);
  if (wait !== null)
    parts.push(
      wait < SOON_MS ? t("library.automation.scanSoon") : t("library.automation.nextScan", { time: formatEta(wait) }),
    );
  parts.push(t("library.automation.translateOn"));
  return parts;
}

/** What SubSmelt will do without being asked, linked to the settings that change it. */
export function AutomationStatus() {
  const { t } = useTranslation();
  const watcher = useWatcherStatusQuery().data;
  const now = useNow(COUNTDOWN_TICK_MS);
  if (!watcher?.running) return null;

  return (
    <Link
      to={AUTOMATION_SETTINGS_HREF}
      title={t("library.automation.change")}
      className="inline-flex min-h-touch min-w-0 items-center py-1 text-xs text-muted hover:text-text hover:underline"
    >
      <span>{automationParts(watcher, now, t).join(" · ")}</span>
    </Link>
  );
}
