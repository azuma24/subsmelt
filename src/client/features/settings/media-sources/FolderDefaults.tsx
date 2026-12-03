import { useId } from "react";
import { overridingFolders } from "../../../../shared/folder-settings";
import { useTranslation } from "../../../i18n";
import { str } from "../../../lib/settings-value";
import { useSwitchPolyfill } from "../../../ui/use-switch-polyfill";
import { useFolderSettings } from "../../folders/folder-model";
import { ScanScheduleRow } from "./ScanScheduleRow";
import { ScanHoldLimitField } from "../sections/ScanHoldLimitField";
import { SELECT } from "./controls";
import { folderList } from "./folder-summary";

const ROW_TITLE = "block text-sm font-medium text-text";

export function FolderDefaults({
  settings,
  updateAndSave,
  updateAndSaveDebounced,
}: {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
  updateAndSaveDebounced: (key: string, value: unknown) => void;
}) {
  const { t } = useTranslation();
  useSwitchPolyfill();
  const headingId = useId();
  const autoTranslateId = useId();
  const noSubtitleId = useId();
  const overrides = overridingFolders(useFolderSettings().entries);

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <div>
        <h3 id={headingId} className="text-sm font-semibold text-text">
          {t("settings.sources.defaults.title")}
        </h3>
        <p className="mt-1 text-xs text-muted">{t("settings.sources.defaults.intro")}</p>
      </div>
      <div className="divide-y divide-border rounded-md border border-border bg-surface-raised">
        <ScanScheduleRow
          value={str(settings.auto_scan_interval, "0")}
          paused={str(settings.watcher_paused, "0") === "1"}
          onChange={(value) => updateAndSave("auto_scan_interval", value)}
        />
        <div className="flex min-h-touch items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <label htmlFor={autoTranslateId} className={ROW_TITLE}>
              {t("settings.sources.defaults.autoTranslate")}
            </label>
            <Overridden id={`${autoTranslateId}-note`} folders={overrides.automation} />
          </div>
          <input
            id={autoTranslateId}
            type="checkbox"
            switch=""
            checked={str(settings.auto_translate, "1") === "1"}
            onChange={(event) => updateAndSave("auto_translate", event.target.checked ? "1" : "0")}
            aria-describedby={overrides.automation.length > 0 ? `${autoTranslateId}-note` : undefined}
            className="shrink-0 accent-accent"
          />
        </div>
        <div className="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:justify-between md:gap-4">
          <div className="min-w-0">
            <label htmlFor={noSubtitleId} className={ROW_TITLE}>
              {t("settings.sources.defaults.noSubtitle")}
            </label>
            <Overridden id={`${noSubtitleId}-note`} folders={overrides.noSubtitle} />
          </div>
          <select
            id={noSubtitleId}
            value={str(settings.transcription_missing_subtitle_behavior, "ask")}
            onChange={(event) => updateAndSave("transcription_missing_subtitle_behavior", event.target.value)}
            aria-describedby={overrides.noSubtitle.length > 0 ? `${noSubtitleId}-note` : undefined}
            className={`${SELECT} md:w-auto md:shrink-0`}
          >
            <option value="ask">{t("settings.transcription.missingAsk")}</option>
            <option value="auto_transcribe">{t("settings.transcription.missingAutoTranscribe")}</option>
            <option value="auto_transcribe_and_translate">
              {t("settings.transcription.missingAutoTranscribeTranslate")}
            </option>
          </select>
        </div>
        <ScanHoldLimitField
          value={str(settings.scan_hold_limit, "0")}
          onChange={(value) => updateAndSaveDebounced("scan_hold_limit", value)}
        />
      </div>
    </section>
  );
}

function Overridden({ id, folders }: { id: string; folders: string[] }) {
  const { t, i18n } = useTranslation();
  if (folders.length === 0) return null;
  return (
    <p id={id} className="mt-1 text-xs text-muted">
      {t("settings.sources.defaults.overridden", {
        count: folders.length,
        folders: folderList(folders, t, i18n.language),
      })}
    </p>
  );
}
