import { Link } from "react-router-dom";
import type {
  FolderSettingsInput,
  Origin,
  QualityOptions,
  ResolvedFolderSettings,
} from "../../../shared/folder-settings";
import { useTranslation } from "../../i18n";
import { FIELDSET, HELP, LEGEND, LINK, SELECT } from "./drawer-styles";
import { QUALITY_OPTIONS, qualityChoiceLabel, qualityChoiceOf } from "./folder-model";

/**
 * The folder's own choice of each translation extra. "Same as" names the
 * value it would inherit and where that comes from: the nearest parent folder
 * that sets it, else the global settings.
 */
export function QualityFieldset({
  draft,
  inherited,
  defaults,
  inheritLabel,
  onChange,
}: {
  draft: FolderSettingsInput;
  inherited: ResolvedFolderSettings | null;
  defaults: QualityOptions;
  inheritLabel: (value: string, origin: Origin) => string;
  onChange: (patch: Partial<FolderSettingsInput>) => void;
}) {
  const { t } = useTranslation();
  return (
    <fieldset className={FIELDSET}>
      <legend className={LEGEND}>{t("folderSettings.quality.legend")}</legend>
      <p className={HELP}>
        {t("folderSettings.quality.hint")}{" "}
        <Link to="/settings?section=engine" className={LINK}>
          {t("folderSettings.languages.changeGlobally")}
        </Link>
      </p>
      {QUALITY_OPTIONS.map(({ key, label, choices }) => {
        const from = inherited?.[key] ?? { value: defaults[key], origin: { from: "global" } as const };
        return (
          <label key={key} className="flex flex-col gap-1 text-sm font-medium text-text">
            {t(label)}
            <select
              className={SELECT}
              value={draft[key]}
              onChange={(event) => onChange({ [key]: event.target.value } as Partial<FolderSettingsInput>)}
            >
              <option value="inherit">
                {inheritLabel(qualityChoiceLabel(key, qualityChoiceOf(from.value), t), from.origin)}
              </option>
              {choices.map((choice) => (
                <option key={choice} value={choice}>
                  {qualityChoiceLabel(key, choice, t)}
                </option>
              ))}
            </select>
          </label>
        );
      })}
    </fieldset>
  );
}
