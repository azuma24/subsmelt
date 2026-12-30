import { useTranslation } from "../../../i18n";
import { str } from "../../../lib/settings-value";
import { TextArea } from "../../../ui/primitives";
import { settingError } from "../../../../shared/settings";
import { CommittedField } from "../committed-input";
import { ToggleRow } from "./shared";

interface Props {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: string) => void;
  updatePrompt: (value: string) => void;
}

export function ScribeCrateFields({ settings, updateAndSave, updatePrompt }: Props) {
  const { t } = useTranslation();
  const beam = str(settings.scribecrate_beam_size);
  const temperature = str(settings.scribecrate_temperature, "0");
  return (
    <fieldset className="space-y-4">
      <legend className="text-sm font-semibold text-text">{t("settings.transcription.decoding")}</legend>
      <div className="grid gap-4 md:grid-cols-2">
        <CommittedField
          label={t("settings.transcription.beam")}
          value={beam}
          type="number"
          min={1}
          max={100}
          step={1}
          placeholder={t("settings.transcription.serverDefault")}
          help={t("settings.transcription.beamHelp")}
          error={settingError("scribecrate_beam_size", beam) ? t("settings.transcription.invalidBeam") : undefined}
          onCommit={(value) => updateAndSave("scribecrate_beam_size", value)}
        />
        <CommittedField
          label={t("settings.transcription.temperature")}
          type="number"
          min={0}
          max={1}
          step="any"
          value={temperature}
          help={t("settings.transcription.temperatureHelp")}
          error={
            settingError("scribecrate_temperature", temperature)
              ? t("settings.transcription.invalidTemperature")
              : undefined
          }
          onCommit={(value) => updateAndSave("scribecrate_temperature", value)}
        />
      </div>
      <TextArea
        label={t("settings.transcription.prompt")}
        rows={2}
        value={str(settings.scribecrate_initial_prompt)}
        onChange={updatePrompt}
        maxLength={2000}
        help={t("settings.transcription.promptHelp")}
      />
      <ToggleRow
        title={t("settings.transcription.wordTiming")}
        description={t("settings.transcription.wordTimingHelp")}
        checked={settings.scribecrate_word_timestamps === "1"}
        onChange={(checked) => updateAndSave("scribecrate_word_timestamps", checked ? "1" : "0")}
      />
    </fieldset>
  );
}
