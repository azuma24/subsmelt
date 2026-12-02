import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../../api";
import { WATCHER_STATUS_QUERY_KEY, useIsMobile, useWatcherStatusQuery } from "../../../hooks";
import { useTranslation } from "../../../i18n";
import { getErrorMessage } from "../../../lib";
import { str } from "../../../lib/settings-value";
import { watcherLabelKey } from "../../../lib/watcher-status";
import { useToast } from "../../../ui/Toast";
import { ActionButton, Field, Select } from "../../../ui/primitives";
import { ToggleRow, labelCls } from "../sections/shared";

export function useWatcherStatusText(): string {
  const { t } = useTranslation();
  const query = useWatcherStatusQuery();
  const watcher = query.data;
  const details = [];
  if (!query.isError && watcher?.running) {
    if (watcher.fileEvents === "watching") details.push(t("settings.sources.watcherFileEvents"));
    if (watcher.fileEvents === "starting") details.push(t("app.watcherStarting"));
    if (watcher.fileEvents === "unavailable") details.push(t("settings.sources.watcherFileEventsUnavailable"));
    if (watcher.pollIntervalMinutes > 0) {
      details.push(t("settings.sources.watcherPollCadence", { minutes: watcher.pollIntervalMinutes }));
    }
  }
  return [t(watcherLabelKey(watcher, query.isError)), ...details].join(" · ");
}

export function WatcherFields({
  settings,
  update,
  updateAndSave,
}: {
  settings: Record<string, unknown>;
  update: (key: string, value: unknown) => void;
  updateAndSave: (key: string, value: unknown) => void;
}) {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const watcherQuery = useWatcherStatusQuery();
  const watcher = watcherQuery.data;
  const status = useWatcherStatusText();
  const [togglingWatcher, setTogglingWatcher] = useState(false);

  const toggleWatcher = async () => {
    if (!watcher || togglingWatcher) return;
    setTogglingWatcher(true);
    try {
      await api.setWatcherEnabled(!watcher.enabled);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: WATCHER_STATUS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ["settings"] }),
      ]);
    } catch (error) {
      addToast(t("settings.watcherError", { message: getErrorMessage(error) }), "error");
    } finally {
      setTogglingWatcher(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 rounded-sm border border-border bg-surface-raised px-3 py-3">
        <div>
          <p className="text-sm font-medium text-text">{t("settings.sources.fileWatcher")}</p>
          <p className="mt-1 text-xs text-muted">{t("settings.sources.fileWatcherDesc")}</p>
          <p role="status" className="mt-2 text-xs text-muted">
            {status}
          </p>
        </div>
        <ActionButton
          variant={watcher?.enabled ? "ghost" : "success"}
          size="sm"
          disabled={!watcher || watcherQuery.isError || togglingWatcher}
          onClick={() => void toggleWatcher()}
        >
          {t(watcher?.enabled ? "settings.watcherPause" : "settings.watcherStart")}
        </ActionButton>
      </div>
      <ToggleRow
        title={t("settings.sources.watcherFileEvents")}
        description={t("settings.sources.watcherFileEventsHint")}
        checked={str(settings.watch_enabled, "0") === "1"}
        onChange={(checked) => updateAndSave("watch_enabled", checked ? "1" : "0")}
      />
      <div className={`grid gap-3 ${isMobile ? "grid-cols-1" : "grid-cols-2"} md:max-w-md`}>
        <Field
          label={t("settings.sources.videoExtensions")}
          value={str(settings.video_extensions)}
          onChange={(v) => update("video_extensions", v)}
          help={t("settings.sources.videoExtensionsHint")}
        />
        <Field
          label={t("settings.sources.subtitleExtensions")}
          value={str(settings.subtitle_extensions)}
          onChange={(v) => update("subtitle_extensions", v)}
          help={t("settings.sources.subtitleExtensionsHint")}
        />
      </div>
      <div className={`grid gap-3 ${isMobile ? "grid-cols-1" : "grid-cols-2"} md:max-w-md`}>
        <Field
          label={t("settings.sources.autoScanInterval")}
          value={str(settings.auto_scan_interval, "0")}
          onChange={(v) => update("auto_scan_interval", v)}
          help={t("settings.sources.autoScanIntervalHint")}
          type="number"
          min={0}
          max={10080}
        />
        <Field
          label={t("settings.sources.monthlyTokenBudget")}
          value={str(settings.monthly_token_budget, "0")}
          onChange={(v) => update("monthly_token_budget", v)}
          help={t("settings.sources.monthlyTokenBudgetHint")}
          type="number"
          min={0}
          max={1000000000000}
        />
      </div>
      <div className="space-y-2">
        <label htmlFor="preferred-chinese" className={labelCls}>
          {t("settings.sources.preferredChinese")}
        </label>
        <Select
          id="preferred-chinese"
          value={str(settings.preferred_chinese, "zh-TW")}
          onChange={(value) => updateAndSave("preferred_chinese", value)}
          className="min-h-touch md:max-w-xs"
        >
          <option value="zh-TW">{t("settings.sources.chineseTraditional")}</option>
          <option value="zh-CN">{t("settings.sources.chineseSimplified")}</option>
        </Select>
        <p className="text-xs leading-5 text-muted">{t("settings.sources.preferredChineseHint")}</p>
      </div>
    </div>
  );
}
