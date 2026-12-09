import { useId } from "react";
import { overridingFolders } from "../../../../shared/folder-settings";
import { useTranslation } from "../../../i18n";
import { useFolderSettings } from "../../folders/folder-model";
import { OverriddenNote } from "../media-sources/OverriddenNote";
import { ReviewPassField } from "./ReviewPassField";
import { ToggleRow } from "./shared";

const TOGGLES = [
  {
    setting: "transcript_cleanup",
    folders: "transcriptCleanup",
    title: "settings.translationEngine.transcriptCleanup",
    hint: "settings.translationEngine.transcriptCleanupHint",
  },
  {
    setting: "quality_checks",
    folders: "qualityChecks",
    title: "settings.translationEngine.qualityChecks",
    hint: "settings.translationEngine.qualityChecksHint",
  },
] as const;

/** The three translation extras, each with the folders that set it their own way. */
export function QualityOptionFields({
  settings,
  updateAndSave,
}: {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
}) {
  const { t } = useTranslation();
  const noteId = useId();
  const overrides = overridingFolders(useFolderSettings().entries);
  const note = (key: keyof typeof overrides) => ({
    id: `${noteId}-${key}`,
    folders: overrides[key],
    describedBy: overrides[key].length > 0 ? `${noteId}-${key}` : undefined,
  });
  const review = note("reviewPass");
  return (
    <>
      {TOGGLES.map(({ setting, folders, title, hint }) => {
        const overridden = note(folders);
        return (
          <div key={setting}>
            <ToggleRow
              title={t(title)}
              description={t(hint)}
              checked={settings[setting] === "1"}
              onChange={(checked) => updateAndSave(setting, checked ? "1" : "0")}
              describedBy={overridden.describedBy}
            />
            <OverriddenNote id={overridden.id} folders={overridden.folders} linked />
          </div>
        );
      })}
      <div>
        <ReviewPassField settings={settings} updateAndSave={updateAndSave} describedBy={review.describedBy} />
        <OverriddenNote id={review.id} folders={review.folders} linked />
      </div>
    </>
  );
}
