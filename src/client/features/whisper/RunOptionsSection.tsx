import { useTranslation } from "../../i18n";
import { Accordion, ProgressSmall, SettingsSection, Select } from "../../ui/primitives";
import type { TranscriptionHost, WhisperModelDescriptor } from "../../types";
import type { ModelDownloadProgress } from "../../hooks";
import { COMMON_LANGS, findDescriptor, hidesOptions, isMetal, selectCls } from "./whisper-shared";
import { LanguageSupportWarning, ModelPicker, OptionsDecidedNote } from "./ModelPicker";
import { useIsMobile } from "../../hooks";
import { Icon } from "../../ui/Icon";
import { languageName } from "../../lib/language-name";

export interface RunOptionsSectionProps {
  /** A server-managed model has no local download or device controls. */
  managedModel?: string;
  modelDescriptors: WhisperModelDescriptor[];
  host: TranscriptionHost;
  effModel: string;
  onModelChange: (modelId: string) => Promise<void>;
  isModelDownloaded: (modelId: string) => boolean | undefined;
  modelDownloads: Record<string, ModelDownloadProgress>;
  effLang: string;
  onLanguageChange: (value: string) => void;
  effDevice: string;
  onDeviceChange: (value: string) => void;
  deviceOptions: string[];
}

const optionLabelCls = "flex flex-col gap-1 text-xs text-muted";

/**
 * "Run options" settings section. Everyday knobs (model/language) stay
 * visible; the device is an expert setting and lives behind the Advanced
 * disclosure. Also renders model-download progress rows.
 */
export function RunOptionsSection({
  managedModel,
  modelDescriptors,
  host,
  effModel,
  onModelChange,
  isModelDownloaded,
  modelDownloads,
  effLang,
  onLanguageChange,
  effDevice,
  onDeviceChange,
  deviceOptions,
}: RunOptionsSectionProps) {
  const isMobile = useIsMobile();
  const { t, i18n } = useTranslation();
  const selectedModel = findDescriptor(modelDescriptors, effModel);
  const languages = COMMON_LANGS.includes(effLang) ? COMMON_LANGS : [...COMMON_LANGS, effLang];
  const languageLabel = (code: string) =>
    code === "auto" ? t("settings.transcription.languageAuto") : languageName(code, i18n.language);
  const languageField = (
    <label className={optionLabelCls}>
      {t("whisper.language")}
      <Select value={effLang} onChange={(value) => onLanguageChange(value)}>
        {languages.map((l) => (
          <option key={l} value={l}>
            {languageLabel(l)}
          </option>
        ))}
      </Select>
      {!managedModel && <LanguageSupportWarning model={selectedModel} language={effLang} />}
    </label>
  );

  if (managedModel) {
    return (
      <SettingsSection title={t("whisper.runOptions")} description={managedModel}>
        <div className="md:max-w-[340px]">{languageField}</div>
      </SettingsSection>
    );
  }

  const knobs = (
    <>
      <div className={`grid gap-3 ${isMobile ? "grid-cols-1" : "grid-cols-2"}`}>
        <label className={optionLabelCls}>
          {t("whisper.model")}
          <ModelPicker
            descriptors={modelDescriptors}
            host={host}
            value={effModel}
            onChange={(modelId) => {
              void onModelChange(modelId);
            }}
            className={selectCls}
            isDownloaded={isModelDownloaded}
          />
          {/* Not-downloaded badge for the currently-selected model */}
          {isModelDownloaded(effModel) === false && modelDownloads[effModel]?.active !== true && (
            <span className="inline-flex items-center gap-1 text-xs text-warning">
              <Icon name="warning" />
              {t("settings.models.notDownloaded")}
            </span>
          )}
        </label>
        {languageField}
      </div>

      <Accordion title={t("whisper.advancedOptions")}>
        {hidesOptions(selectedModel) && (
          <div className="mb-3">
            <OptionsDecidedNote model={selectedModel} />
          </div>
        )}
        <div className={`grid gap-3 ${isMobile ? "grid-cols-1" : "grid-cols-3"}`}>
          {!isMetal(host) && (
            <label className={optionLabelCls}>
              {t("whisper.device")}
              <Select value={effDevice} onChange={(value) => onDeviceChange(value)}>
                {deviceOptions.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </Select>
            </label>
          )}
        </div>
      </Accordion>
    </>
  );
  const downloads = (
    <>
      {/* Model download progress — shown when a model is being downloaded */}
      {Object.entries(modelDownloads)
        .filter(([, dl]) => dl.active)
        .map(([modelId, dl]) => (
          <div
            key={modelId}
            className="flex items-center gap-3 rounded-sm border border-warning-line bg-warning-soft px-3 py-2"
          >
            <span className="text-xs text-warning shrink-0">{t("whisper.modelDownloading", { model: modelId })}</span>
            <div className="flex-1">
              <ProgressSmall pct={dl.pct} large />
            </div>
          </div>
        ))}
    </>
  );

  // On a phone the knobs fold behind their current values, so the files to transcribe start on the first screen.
  if (isMobile)
    return (
      <>
        <Accordion
          title={t("whisper.runOptions")}
          summary={[selectedModel.label, languageLabel(effLang)].join(" · ")}
          heading
        >
          <div className="space-y-4">
            <p className="text-xs text-faint">{t("whisper.runOptionsHint")}</p>
            {knobs}
          </div>
        </Accordion>
        {downloads}
      </>
    );
  return (
    <SettingsSection title={t("whisper.runOptions")} description={t("whisper.runOptionsHint")}>
      {knobs}
      {downloads}
    </SettingsSection>
  );
}
