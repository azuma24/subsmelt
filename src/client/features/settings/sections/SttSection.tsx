import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { languageName } from "../../../lib/language-name";
import { REDACTED_SECRET } from "../settings-model";
import { LemonadeFields } from "./LemonadeFields";
import { ScribeCrateFields } from "./ScribeCrateFields";
import { ServiceComparison } from "./ServiceComparison";
import { useTranslation } from "../../../i18n";
import { Accordion, ActionButton, Select, Tabs } from "../../../ui/primitives";
import { CommittedField } from "../committed-input";
import { SecretForNewServer, useHeldMoves } from "../NewServerSecret";
import { movesToAnotherServer } from "../../../../shared/llm";
import { transcriptionProvider, type TranscriptionProvider } from "../../../../shared/transcription";
import { useToast } from "../../../ui/Toast";
import { str } from "../../../lib/settings-value";
import { ModelManagerPanel } from "../ModelManagerPanel";
import { speechCheckMessage, TranscriptionReadinessPanel } from "../TranscriptionReadinessPanel";
import { SttAdvancedFields } from "./SttAdvancedFields";
import { GpuSharingFields } from "./GpuSharingFields";
import { COMMON_LANGS, descriptorsFrom, findDescriptor, transcriptionHost } from "../../whisper/whisper-shared";
import { LanguageSupportWarning, ModelPicker } from "../../whisper/ModelPicker";
import { ToggleRow, labelCls, selectCls } from "./shared";
import { useTranscriptionHealthQuery } from "../../../hooks";
import { Icon } from "../../../ui/Icon";

/** Everything that differs between the services beside their own fields. */
const services = {
  whisper: {
    name: "Subsmelt",
    urlExample: "http://192.168.1.10:8001",
    urlHelp: "settings.transcription.backendUrlHelp",
    tokenHelp: "settings.transcription.backendTokenHelp",
    guide: undefined,
  },
  scribecrate: {
    name: "Scribecrate",
    urlExample: "http://192.168.1.10:9000",
    urlHelp: "settings.transcription.scribecrateUrlHelp",
    tokenHelp: "settings.transcription.scribecrateTokenHelp",
    guide: {
      href: "https://github.com/hwdsl2/scribecrate#quick-start",
      label: "settings.transcription.scribecrateSetupGuide",
    },
  },
  lemonade: {
    name: "Lemonade",
    urlExample: "http://192.168.1.10:13305",
    urlHelp: "settings.transcription.lemonadeUrlHelp",
    tokenHelp: "settings.transcription.lemonadeTokenHelp",
    guide: { href: "https://lemonade-server.ai/docs/", label: "settings.transcription.lemonadeSetupGuide" },
  },
} as const satisfies Record<TranscriptionProvider, unknown>;
const serviceNames = {
  whisper: services.whisper.name,
  scribecrate: services.scribecrate.name,
  lemonade: services.lemonade.name,
};
const serviceTabs = Object.entries(services).map(([key, { name }]) => ({ key, label: name }));

interface SttSectionProps {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
  updateManyAndSave: (updates: Record<string, unknown>, tokenUrls: Record<string, string>) => void;
  updatePrompt: (value: string) => void;
  dirty: boolean;
  onTest: () => Promise<boolean>;
}

/** Looking at another connection must never change where jobs send media. */
export function SttSection(props: SttSectionProps) {
  const { settings, updateAndSave } = props;
  const { t, i18n } = useTranslation();
  const panelId = useId();
  const active = transcriptionProvider(settings.transcription_provider);
  const [tab, setTab] = useState<TranscriptionProvider>();
  const provider = tab ?? active;
  const heading = t("settings.transcription.provider");
  const language = str(settings.transcription_language, "auto");
  const languages = COMMON_LANGS.includes(language) ? COMMON_LANGS : [...COMMON_LANGS, language];

  return (
    <div data-testid="primary-content" className="space-y-5">
      <ToggleRow
        title={t("settings.transcription.enableLabel")}
        description={t("settings.transcription.enableHelp")}
        checked={settings.transcription_enabled === "1"}
        onChange={(checked) => updateAndSave("transcription_enabled", checked ? "1" : "0")}
      />
      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-text">{heading}</h3>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Tabs
            ariaLabel={heading}
            panelId={panelId}
            className="w-full max-w-full sm:w-80 [&>button]:flex-1"
            tabs={serviceTabs}
            activeKey={provider}
            onSelect={(key) => setTab(transcriptionProvider(key))}
          />
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
            {t("settings.transcription.activeService")} <strong className="text-text">{services[active].name}</strong>
          </p>
        </div>
        <ServiceComparison names={serviceNames} active={active} />
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={`${panelId}-${provider}`}>
        <ProviderPanel key={provider} {...props} provider={provider} active={provider === active} />
      </div>
      <fieldset className="space-y-4 border-t border-border">
        <legend className="pr-3 text-sm font-semibold text-text">{t("settings.transcription.commonSettings")}</legend>
        <div className="md:max-w-[340px]">
          <Select
            label={t("settings.transcription.language")}
            value={language}
            onChange={(value) => updateAndSave("transcription_language", value)}
          >
            {languages.map((code) => (
              <option key={code} value={code}>
                {code === "auto" ? t("settings.transcription.languageAuto") : languageName(code, i18n.language)}
              </option>
            ))}
          </Select>
        </div>
        {/* Lemonade reads audio files only, so there is nothing to choose. */}
        {active !== "lemonade" && (
          <ToggleRow
            title={t("processing.audioOnly")}
            description={t(
              active === "scribecrate" ? "processing.scribecrateAudioOnlyHelp" : "processing.audioOnlyHelp",
            )}
            checked={str(settings.transcription_audio_only_upload, "1") === "1"}
            onChange={(checked) => updateAndSave("transcription_audio_only_upload", checked ? "1" : "0")}
          />
        )}
        <GpuSharingFields settings={settings} updateAndSave={updateAndSave} />
      </fieldset>
    </div>
  );
}

function ProviderPanel({
  provider,
  active,
  settings,
  dirty,
  onTest,
  updateAndSave,
  updateManyAndSave,
  updatePrompt,
}: SttSectionProps & { provider: TranscriptionProvider; active: boolean }) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const service = services[provider];
  const urlKey = `${provider}_backend_url`;
  const tokenKey = `${provider}_backend_token`;
  const savedUrl = str(settings[urlKey]);
  const savedToken = str(settings[tokenKey]);
  const shown = { ...settings, transcription_provider: provider, transcription_backend_url: savedUrl };
  const newUrl = useHeldMoves<string>((held) => {
    if (held.url !== undefined) addToast(t("settings.transcription.newUrlNotSaved"), "error");
  });
  const heldUrl = newUrl.get("url");
  const pending = dirty || heldUrl !== undefined;
  // Tab moves focus before React renders the URL committed on blur.
  const displayedUrl = useRef(savedUrl);
  useLayoutEffect(() => {
    displayedUrl.current = savedUrl;
  }, [savedUrl]);
  const commitUrl = (url: string) => {
    if (savedToken && movesToAnotherServer(savedUrl, url)) return newUrl.hold("url", url);
    newUrl.release("url");
    displayedUrl.current = url;
    updateAndSave(urlKey, url);
  };
  // Keep the token field mounted when a URL blur saves, but bind an edit
  // to the server shown when focus arrived, even through a refetch.
  const tokenTarget = useRef(savedUrl);
  const saveToken = (token: string, target = savedUrl) =>
    updateManyAndSave({ [tokenKey]: token }, { [tokenKey]: target });
  const saveUrlWithToken = (token: string) => {
    if (heldUrl === undefined) return;
    newUrl.release("url");
    updateManyAndSave({ [urlKey]: heldUrl, [tokenKey]: token }, { [tokenKey]: heldUrl });
  };

  // Only the active, enabled connection polls. Test can probe either saved server.
  const configured = Boolean(savedUrl.trim());
  const poll = active && configured && !pending && settings.transcription_enabled === "1";
  const healthQuery = useTranscriptionHealthQuery(poll, provider, savedUrl);
  const { refetch } = healthQuery;
  const refetchHealth = useCallback(() => void refetch(), [refetch]);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState(false);
  const test = async () => {
    setTested(true);
    if (newUrl.get("url") !== undefined || !configured) return;
    setTesting(true);
    try {
      if (await onTest()) await healthQuery.refetch();
    } finally {
      setTesting(false);
    }
  };
  const health = !pending && configured && !healthQuery.isError ? healthQuery.data : undefined;
  const result = () => {
    if (testing) return;
    if (heldUrl !== undefined && tested) return { ok: false, message: t("settings.transcription.saveUrlFirst") };
    if (pending) return;
    if (!configured)
      return tested ? { ok: false, message: t("settings.transcription.readiness.missingUrl") } : undefined;
    if (healthQuery.isError) return { ok: false, message: t("errors.loadFailed") };
    if (health) return speechCheckMessage(health, t);
  };
  const status = result();
  const capabilities = health?.health?.capabilities;
  const modelDescriptors = descriptorsFrom(capabilities);
  const host = transcriptionHost(capabilities);
  const model = str(settings.transcription_model, "small");

  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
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
          placeholder={service.urlExample}
          help={t(service.urlHelp)}
        />
        {heldUrl === undefined ? (
          <div
            onFocusCapture={() => {
              tokenTarget.current = displayedUrl.current;
            }}
          >
            <CommittedField
              label={t("settings.transcription.backendToken")}
              value={savedToken === REDACTED_SECRET ? "" : savedToken}
              onCommit={(token) => saveToken(token, tokenTarget.current)}
              type="password"
              placeholder={savedToken ? "••••••••" : ""}
              help={t(service.tokenHelp)}
            />
            {savedToken && (
              <ActionButton variant="quiet" size="sm" onClick={() => saveToken("")}>
                {t("settings.transcription.removeToken")}
              </ActionButton>
            )}
          </div>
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
      <div className="flex flex-wrap items-center gap-3">
        <ActionButton variant="ghost" size="sm" busy={testing} onClick={test}>
          {testing ? t("app.testing") : t("settings.transcription.testButton")}
        </ActionButton>
        {!active && (
          <ActionButton
            size="sm"
            disabled={!configured || pending || testing}
            onClick={() => updateAndSave("transcription_provider", provider)}
          >
            {t("settings.transcription.useService", { service: service.name })}
          </ActionButton>
        )}
        {service.guide && (
          <a
            href={service.guide.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-touch items-center gap-1 text-sm font-medium text-accent underline underline-offset-4"
          >
            {t(service.guide.label)}
            <span aria-hidden="true">↗</span>
          </a>
        )}
        {status ? (
          <span role="status" className={`text-sm wrap-anywhere ${status.ok ? "text-success" : "text-danger"}`}>
            <Icon name={status.ok ? "done" : "error"} /> {status.message}
          </span>
        ) : (
          !active &&
          !configured && <span className="text-xs text-muted">{t("settings.transcription.activateHint")}</span>
        )}
      </div>
      {provider === "lemonade" && (
        <LemonadeFields
          settings={settings}
          updateAndSave={updateAndSave}
          models={capabilities?.lemonadeModels}
          onModelsChanged={refetchHealth}
        />
      )}
      {provider === "scribecrate" && (
        <>
          <div className="text-xs leading-6 text-muted">
            {capabilities?.models?.[0] && (
              <p>
                {t("settings.transcription.model")}{" "}
                <strong className="text-text wrap-anywhere">{capabilities.models[0]}</strong>
              </p>
            )}
            {t("settings.transcription.managedOnHost")}
          </div>
          <ScribeCrateFields settings={settings} updateAndSave={updateAndSave} updatePrompt={updatePrompt} />
        </>
      )}
      {provider === "whisper" && (
        <>
          <div className="md:max-w-[340px]">
            <label className={labelCls}>{t("settings.transcription.model")}</label>
            <ModelPicker
              ariaLabel={t("settings.transcription.model")}
              descriptors={modelDescriptors}
              host={host}
              value={model}
              onChange={(modelId) => updateAndSave("transcription_model", modelId)}
              className={selectCls}
            />
            <LanguageSupportWarning
              model={findDescriptor(modelDescriptors, model)}
              language={str(settings.transcription_language, "auto")}
            />
          </div>
          <SttAdvancedFields settings={shown} updateAndSave={updateAndSave} host={host} />
          {active && !pending && settings.transcription_enabled !== "1" && !health && (
            <div className="flex flex-wrap justify-between gap-2 text-xs text-muted">
              <span>{t("settings.transcription.readiness.disabledSummary")}</span>
              {configured && (
                <span>
                  {t("settings.transcription.readiness.backendReachability")} ·{" "}
                  <span>{t("settings.transcription.readiness.skipped")}</span>
                </span>
              )}
            </div>
          )}
          {active && configured && !pending && (health || settings.transcription_enabled === "1") && (
            <Accordion title={t("settings.transcription.readiness.title")}>
              <TranscriptionReadinessPanel settings={shown} healthQuery={healthQuery} dirty={pending} />
            </Accordion>
          )}
          {poll && (
            <Accordion title={t("settings.models.title")}>
              <ModelManagerPanel enabled host={host} />
            </Accordion>
          )}
        </>
      )}
    </div>
  );
}
