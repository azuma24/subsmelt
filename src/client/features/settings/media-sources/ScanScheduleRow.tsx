import { useId } from "react";
import { useWatcherStatusQuery } from "../../../hooks";
import { useTranslation } from "../../../i18n";
import { useNow } from "../../../lib/use-now";
import { msUntilNextScan } from "../../../lib/watcher-status";
import { COUNTDOWN_TICK_MS } from "../../library/AutomationStatus";
import { formatEta } from "../../dashboard/eta";
import { SELECT } from "./controls";

// Minutes, as auto_scan_interval stores them; "0" turns scheduled scans off.
const CHOICES = [
  { minutes: "0", key: "off" },
  { minutes: "15", key: "every15" },
  { minutes: "30", key: "every30" },
  { minutes: "60", key: "hourly" },
  { minutes: "360", key: "every6h" },
  { minutes: "1440", key: "daily" },
] as const;

/** How often SubSmelt looks for new files on its own, and when it looks next. */
export function ScanScheduleRow({
  value,
  paused,
  onChange,
}: {
  value: string;
  /** Monitoring is paused, so a schedule is kept but does not run. */
  paused: boolean;
  onChange: (minutes: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const watcher = useWatcherStatusQuery().data;
  const custom = !CHOICES.some((choice) => choice.minutes === value);
  const wait = msUntilNextScan(watcher, useNow(COUNTDOWN_TICK_MS));
  const note =
    value === "0"
      ? t("settings.sources.scanEvery.offNote")
      : paused
        ? t("settings.sources.scanEvery.pausedNote")
        : wait !== null
          ? t("library.automation.nextScan", { time: formatEta(wait) })
          : null;

  return (
    <div className="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:justify-between md:gap-4">
      <div className="min-w-0">
        <label htmlFor={id} className="block text-sm font-medium text-text">
          {t("settings.sources.scanEvery.label")}
        </label>
        {note && (
          <p id={`${id}-note`} className="mt-1 text-xs text-muted">
            {note}
          </p>
        )}
      </div>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-describedby={note ? `${id}-note` : undefined}
        className={`${SELECT} md:w-auto md:shrink-0`}
      >
        {CHOICES.map((choice) => (
          <option key={choice.minutes} value={choice.minutes}>
            {t(`settings.sources.scanEvery.${choice.key}`)}
          </option>
        ))}
        {custom && <option value={value}>{t("settings.sources.scanEvery.custom", { minutes: value })}</option>}
      </select>
    </div>
  );
}
