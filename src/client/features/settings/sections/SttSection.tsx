import type { UseQueryResult } from "@tanstack/react-query";
import { useTranslation } from "../../../i18n";
import type { TranscriptionHealth } from "../../../types";
import { ActionButton, Select } from "../../../ui/primitives";
import { CommittedField } from "../committed-input";
import { SecretForNewServer, useHeldMoves } from "../NewServerSecret";
import { REDACTED_SECRET } from "../settings-model";
import { movesToAnotherServer } from "../../../../shared/llm";
import { useToast } from "../../../ui/Toast";
import { str } from "../../../lib/settings-value";
import { ModelManagerPanel } from "../ModelManagerPanel";
import { TranscriptionReadinessPanel } from "../TranscriptionReadinessPanel";
import { SttAdvancedFields } from "./SttAdvancedFields";
import { GpuSharingFields } from "./GpuSharingFields";
import { descriptorsFrom, findDescriptor, transcriptionHost } from "../../whisper/whisper-shared";
import { LanguageSupportWarning, ModelPicker } from "../../whisper/ModelPicker";
import { ToggleRow, labelCls, selectCls } from "./shared";
import { useIsMobile } from "../../../hooks";
import { Icon } from "../../../ui/Icon";

/** Whisper's source-language shortlist. `auto` plus the four bundled hints. */
const STT_LANGUAGE_OPTIONS: { value: string; labelKey: string }[] = [
  { value: "auto", labelKey: "settings.transcription.languageAuto" },
  { value: "en", labelKey: "settings.transcription.languageEnglish" },
  { value: "ja", labelKey: "settings.transcription.languageJapanese" },
  { value: "zh", labelKey: "settings.transcription.languageChinese" },
  { value: "ko", labelKey: "settings.transcription.languageKorean" },
];

interface SttSectionProps {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
  updateManyAndSave: (updates: Record<string, unknown>) => void;
  healthQuery: UseQueryResult<TranscriptionHealth>;
  dirty: boolean;
  /** `urlWaitsForToken`: the URL shown is not saved, so Test would reach the saved backend instead. */
  onTest: (urlWaitsForToken: boolean) => void;
  testing: boolean;
  testResult: { ok: boolean; message: string } | null;
}

/** Speech-to-Text. The advanced group lives in its own file. */
export function SttSection({
  settings,
  updateAndSave,
  updateManyAndSave,
  healthQuery,
  dirty,
  onTest,
  testing,
  testResult,
}: SttSectionProps) {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const { addToast } = useToast();
  const scribeCrate = settings.transcription_provider === "scribecrate";
  const savedUrl = str(settings.transcription_backend_url);
  // A URL on another server waits here while a token is saved, and is saved together with the token for it.
  const newUrl = useHeldMoves<string>((held) => {
    if (held.url !== undefined) addToast(t("settings.transcription.newUrlNotSaved"), "error");
  });
  const heldUrl = newUrl.get("url");
  const savedToken = str(settings.transcription_backend_token);
  const commitUrl = (url: string) => {
    // Any token counts: one saved moments ago is still plain text here until the page refetches.
    if (savedToken && movesToAnotherServer(savedUrl, url)) return newUrl.hold("url", url);
    newUrl.release("url");
    updateAndSave("transcription_backend_url", url);
  };
  const saveUrlWithToken = (token: string) => {
    if (heldUrl === undefined) return;
    newUrl.release("url");
    updateManyAndSave({ transcription_backend_url: heldUrl, transcription_backend_token: token });
  };

  // Before health loads this falls back to the known Whisper sizes; the picker
  // always lists the saved model so a value like large-v3 is never dropped.
  const capabilities = healthQuery.data?.health?.capabilities;
  const modelDescriptors = descriptorsFrom(capabilities);
  const host = transcriptionHost(capabilities);
  const selectedSttModel = str(settings.transcription_model, "small");
  const selectedDescriptor = findDescriptor(modelDescriptors, selectedSttModel);
  const selectedLanguage = str(settings.transcription_language, "auto");
  const languageOptions = STT_LANGUAGE_OPTIONS.some((opt) => opt.value === selectedLanguage)
    ? STT_LANGUAGE_OPTIONS
    : [...STT_LANGUAGE_OPTIONS, { value: selectedLanguage, labelKey: "" }];

  return (
    <div data-testid="primary-content" className="space-y-4">
      <ToggleRow
        title={t("settings.transcription.enableLabel")}
        description={t("settings.transcription.enableHelp")}
        checked={str(settings.transcription_enabled, "0") === "1"}
        onChange={(checked) => updateAndSave("transcription_enabled", checked ? "1" : "0")}
      />
      <div className="md:max-w-[340px]">
        <label className={labelCls}>{t("settings.transcription.provider")}</label>
        <Select
          ariaLabel={t("settings.transcription.provider")}
          value={scribeCrate ? "scribecrate" : "whisper"}
          onChange={(value) => updateAndSave("transcription_provider", value)}
        >
          <option value="whisper">SubSmelt Whisper</option>
          <option value="scribecrate">ScribeCrate</option>
        </Select>
      </div>
      <div className="md:max-w-[340px]">
        <CommittedField
          label={t("settings.transcription.backendUrl")}
          value={heldUrl ?? savedUrl}
          onCommit={commitUrl}
          onEscape={
            heldUrl === undefined
              ? undefined
              : () => {
                  newUrl.release("url");
                  return savedUrl;
                }
          }
          placeholder={scribeCrate ? "http://192.168.1.10:9000" : "http://192.168.1.10:8001"}
          help={t(scribeCrate ? "settings.transcription.scribecrateUrlHelp" : "settings.transcription.backendUrlHelp")}
        />
      </div>
      <div className="md:max-w-[340px]">
        {heldUrl === undefined ? (
          <>
            <CommittedField
              label={t("settings.transcription.backendToken")}
              value={savedToken === REDACTED_SECRET ? "" : savedToken}
              onCommit={(v) => updateAndSave("transcription_backend_token", v)}
              type="password"
              placeholder={savedToken ? "••••••••" : ""}
              help={t(
                scribeCrate ? "settings.transcription.scribecrateTokenHelp" : "settings.transcription.backendTokenHelp",
              )}
            />
            {savedToken && (
              <button
                type="button"
                onClick={() => updateAndSave("transcription_backend_token", "")}
                className="mt-2 min-h-touch rounded-sm border border-border bg-surface px-3 text-xs text-muted hover:text-text"
              >
                {t("settings.transcription.removeToken")}
              </button>
            )}
          </>
        ) : (
          <SecretForNewServer
            label={t("settings.transcription.newUrlToken")}
            help={t("settings.transcription.newUrlTokenHelp")}
            required={false}
            onSave={saveUrlWithToken}
            onCancel={() => newUrl.release("url")}
          />
        )}
      </div>
      <div className={`flex ${isMobile ? "flex-col" : "items-center"} gap-3`}>
        <ActionButton variant="ghost" size="sm" disabled={testing} onClick={() => onTest(heldUrl !== undefined)}>
          {testing ? t("app.testing") : t("settings.transcription.testButton")}
        </ActionButton>
        {testResult && (
          <span className={`text-sm ${testResult.ok ? "text-success" : "text-danger"}`}>
            <Icon name={testResult.ok ? "done" : "error"} /> {testResult.message}
          </span>
        )}
      </div>
      <div className={`grid gap-3 ${isMobile ? "grid-cols-1" : "grid-cols-2"}`}>
        {!scribeCrate && (
          <div>
            <label className={labelCls}>{t("settings.transcription.model")}</label>
            <ModelPicker
              ariaLabel={t("settings.transcription.model")}
              descriptors={modelDescriptors}
              host={host}
              value={selectedSttModel}
              onChange={(modelId) => updateAndSave("transcription_model", modelId)}
              className={selectCls}
            />
          </div>
        )}
        <div>
          <label className={labelCls}>{t("settings.transcription.language")}</label>
          <Select
            ariaLabel={t("settings.transcription.language")}
            value={selectedLanguage}
            onChange={(value) => updateAndSave("transcription_language", value)}
          >
            {languageOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.labelKey ? t(opt.labelKey) : opt.value}
              </option>
            ))}
          </Select>
          {!scribeCrate && <LanguageSupportWarning model={selectedDescriptor} language={selectedLanguage} />}
        </div>
      </div>
      <GpuSharingFields settings={settings} updateAndSave={updateAndSave} />
      <TranscriptionReadinessPanel settings={settings} healthQuery={healthQuery} dirty={dirty} />

      {/* Speech-to-text model manager — proxied to the configured backend. Requires a
          backend URL to be set; download progress streams over SSE. */}
      {!scribeCrate && <ModelManagerPanel enabled={Boolean(savedUrl)} host={host} />}

      <ToggleRow
        title={t("processing.audioOnly")}
        description={t(scribeCrate ? "processing.scribecrateAudioOnlyHelp" : "processing.audioOnlyHelp")}
        checked={str(settings.transcription_audio_only_upload, "1") === "1"}
        onChange={(checked) => updateAndSave("transcription_audio_only_upload", checked ? "1" : "0")}
      />

      <SttAdvancedFields settings={settings} updateAndSave={updateAndSave} host={host} />
    </div>
  );
}
