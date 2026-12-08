import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../../api";
import { WATCHER_STATUS_QUERY_KEY, useIsMobile, useWatcherStatusQuery } from "../../../hooks";
import { useTranslation } from "../../../i18n";
import { getErrorMessage } from "../../../lib";
import { str } from "../../../lib/settings-value";
import { watcherLabelKey } from "../../../lib/watcher-status";
import { useToast } from "../../../ui/Toast";
import { ActionButton } from "../../../ui/primitives";
import { CommittedField } from "../committed-input";

export function useWatcherStatusText(): string {
  const { t } = useTranslation();
  const query = useWatcherStatusQuery();
  const watcher = query.data;
  const details = [];
  if (!query.isError && watcher?.running) {
    details.push(t("settings.sources.watcherPollCadence", { minutes: watcher.pollIntervalMinutes }));
  }
  return [t(watcherLabelKey(watcher, query.isError)), ...details].join(" · ");
}

export function WatcherFields({
  settings,
  updateAndSave,
}: {
  settings: Record<string, unknown>;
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
      await api.setWatcherEnabled(!watcher.running);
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
          variant={watcher?.running ? "ghost" : "success"}
          size="sm"
          disabled={!watcher || watcherQuery.isError || togglingWatcher}
          onClick={() => void toggleWatcher()}
        >
          {t(watcher?.running ? "settings.watcherPause" : "settings.watcherStart")}
        </ActionButton>
      </div>
      <div className={`grid gap-3 ${isMobile ? "grid-cols-1" : "grid-cols-2"} md:max-w-md`}>
        <CommittedField
          label={t("settings.sources.monthlyTokenBudget")}
          value={str(settings.monthly_token_budget, "0")}
          onCommit={(v) => updateAndSave("monthly_token_budget", v)}
          help={t("settings.sources.monthlyTokenBudgetHint")}
          type="number"
          min={0}
          max={1000000000000}
        />
      </div>
    </div>
  );
}
