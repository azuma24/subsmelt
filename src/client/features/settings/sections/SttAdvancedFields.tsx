import { Link } from "react-router-dom";
import { useTranslation } from "../../../i18n";
import { transcriptionProvider } from "../../../../shared/transcription";
import { Accordion } from "../../../ui/primitives";
import { CommittedField } from "../committed-input";
import { str } from "../../../lib/settings-value";
import type { TranscriptionHost } from "../../../types";
import { isMetal } from "../../whisper/whisper-shared";

interface SttAdvancedFieldsProps {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
  host: TranscriptionHost;
}

/**
 * The device. A Metal backend picks it itself, so it is hidden there; the
 * stored value stays for when a PC backend is connected again.
 */
export function SttDeviceFields({ settings, updateAndSave, host }: SttAdvancedFieldsProps) {
  const { t } = useTranslation();
  if (isMetal(host) || transcriptionProvider(settings.transcription_provider) !== "whisper") return null;
  return (
    <CommittedField
      label={t("settings.transcription.device")}
      value={str(settings.transcription_device, "cpu")}
      onCommit={(v) => updateAndSave("transcription_device", v)}
      help={t("settings.transcription.deviceHelp")}
    />
  );
}

export function SttAdvancedFields({ settings, updateAndSave, host }: SttAdvancedFieldsProps) {
  const { t } = useTranslation();
  return (
    <Accordion title={t("settings.advanced")}>
      <div className="space-y-4">
        <div className="md:max-w-[320px]">
          <SttDeviceFields settings={settings} updateAndSave={updateAndSave} host={host} />
        </div>
        <Link
          to="/settings?section=sources"
          className="inline-flex min-h-touch items-center text-sm font-medium text-accent underline"
        >
          {t("settings.sources.noSubtitleLink")}
        </Link>
      </div>
    </Accordion>
  );
}
