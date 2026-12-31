import { useId } from "react";
import type { LemonadeModel } from "../../../../shared/transcription";
import { useTranslation } from "../../../i18n";
import { str } from "../../../lib/settings-value";
import { Select } from "../../../ui/primitives";
import { LemonadeDownload } from "./LemonadeDownload";

interface Props {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: string) => void;
  /** The Whisper sizes the server offers, once a check has listed them. */
  models?: LemonadeModel[];
  /** List the models again after a download. */
  onModelsChanged: () => void;
}

export function LemonadeFields({ settings, updateAndSave, models = [], onModelsChanged }: Props) {
  const { t, i18n } = useTranslation();
  const noteId = useId();
  const model = str(settings.lemonade_model);
  const selected = models.find(({ id }) => id === model);
  const downloadsFirst = selected?.downloaded === false;
  const options: LemonadeModel[] = selected ? models : [{ id: model, downloaded: true }, ...models];
  const size = new Intl.NumberFormat(i18n.language, { maximumSignificantDigits: 2 });
  const label = ({ id, sizeGb, downloaded }: LemonadeModel) => {
    const details = [
      sizeGb !== undefined && `${size.format(sizeGb)} GB`,
      !downloaded && t("settings.transcription.lemonadeNotDownloaded"),
    ].filter(Boolean);
    return details.length ? `${id} (${details.join(", ")})` : id;
  };
  return (
    <div className="space-y-1.5 md:max-w-[340px]">
      <Select
        label={t("settings.transcription.model")}
        value={model}
        onChange={(value) => updateAndSave("lemonade_model", value)}
        aria-describedby={downloadsFirst ? noteId : undefined}
      >
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {label(option)}
          </option>
        ))}
      </Select>
      {downloadsFirst && (
        <>
          <p id={noteId} className="text-xs text-muted">
            {t("settings.transcription.lemonadeFirstUse")}
          </p>
          <LemonadeDownload
            key={model}
            model={model}
            server={str(settings.lemonade_backend_url)}
            onSettled={onModelsChanged}
          />
        </>
      )}
    </div>
  );
}
