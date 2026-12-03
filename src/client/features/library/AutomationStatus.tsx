import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { WatcherStatus } from "../../../shared/watcher";
import { useSettingsQuery, useWatcherStatusQuery } from "../../hooks";
import { useTranslation, type TFunction } from "../../i18n";
import { msUntilNextScan } from "../../lib/watcher-status";
import { formatEta } from "../dashboard/eta";

// The countdown is shown in minutes, so a half-minute tick keeps it honest.
const TICK_MS = 30_000;
const SOON_MS = 60_000;
export const AUTOMATION_SETTINGS_HREF = "/settings?section=sources";

/** True while SubSmelt scans on its own, by schedule or by watching for files. */
export function useScansOnItsOwn(): boolean {
  return useWatcherStatusQuery().data?.running === true;
}

export function automationParts(watcher: WatcherStatus, autoTranslate: boolean, now: number, t: TFunction): string[] {
  const parts: string[] = [];
  if (watcher.fileEvents === "watching") parts.push(t("library.automation.watching"));
  const wait = msUntilNextScan(watcher, now);
  if (wait !== null)
    parts.push(
      wait < SOON_MS ? t("library.automation.scanSoon") : t("library.automation.nextScan", { time: formatEta(wait) }),
    );
  parts.push(t(autoTranslate ? "library.automation.translateOn" : "library.automation.translateOff"));
  return parts;
}

/** What SubSmelt will do without being asked, linked to the settings that change it. */
export function AutomationStatus() {
  const { t } = useTranslation();
  const watcher = useWatcherStatusQuery().data;
  const settings = useSettingsQuery().data as Record<string, unknown> | undefined;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  if (!watcher?.running) return null;

  return (
    <Link
      to={AUTOMATION_SETTINGS_HREF}
      title={t("library.automation.change")}
      className="inline-flex min-h-touch min-w-0 items-center py-1 text-xs text-muted hover:text-text hover:underline"
    >
      <span>{automationParts(watcher, settings?.auto_translate !== "0", now, t).join(" · ")}</span>
    </Link>
  );
}
