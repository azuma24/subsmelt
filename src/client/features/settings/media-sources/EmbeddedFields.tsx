import { parseLanguageList } from "../../../../shared/embedded-subtitles";
import { useTranslation } from "../../../i18n";
import { languageName } from "../../../lib/language-name";
import { str } from "../../../lib/settings-value";
import { CommittedField } from "../committed-input";
import { ToggleRow } from "../sections/shared";

const on = (value: unknown, fallback: "0" | "1") => str(value, fallback) === "1";

export function useEmbeddedSummary(settings: Record<string, unknown>): string {
  const { t } = useTranslation();
  if (!on(settings.embedded_subtitles, "1")) return t("settings.sources.embedded.summaryOff");
  return t(`settings.sources.embedded.${on(settings.embedded_scan_extract, "0") ? "summaryExtract" : "summaryOn"}`);
}

/** What SubSmelt does with the subtitle tracks inside videos. */
export function EmbeddedFields({
  settings,
  updateAndSave,
}: {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
}) {
  const { t, i18n } = useTranslation();
  const toggle = (key: string) => (checked: boolean) => updateAndSave(key, checked ? "1" : "0");
  const languages = str(settings.embedded_languages);
  const named = parseLanguageList(languages).map((code) => languageName(code, i18n.language));
  return (
    <div className="space-y-4">
      <ToggleRow
        title={t("settings.sources.embedded.use")}
        description={t("settings.sources.embedded.useHelp")}
        checked={on(settings.embedded_subtitles, "1")}
        onChange={toggle("embedded_subtitles")}
      />
      <ToggleRow
        title={t("settings.sources.embedded.scan")}
        description={t("settings.sources.embedded.scanHelp")}
        checked={on(settings.embedded_scan_extract, "0")}
        onChange={toggle("embedded_scan_extract")}
      />
      <ToggleRow
        title={t("settings.sources.embedded.srt")}
        description={t("settings.sources.embedded.srtHelp")}
        checked={on(settings.embedded_srt_copy, "0")}
        onChange={toggle("embedded_srt_copy")}
      />
      <div className="md:max-w-md">
        <CommittedField
          label={t("settings.sources.embedded.languages")}
          value={languages}
          onCommit={(value) => updateAndSave("embedded_languages", parseLanguageList(value).join(", "))}
          placeholder="eng, jpn, zh-Hant"
          help={
            named.length > 0
              ? t("settings.sources.embedded.languagesSet", { languages: named.join(", ") })
              : t("settings.sources.embedded.languagesHelp")
          }
        />
      </div>
    </div>
  );
}
