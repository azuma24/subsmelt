import { Link } from "react-router-dom";
import { useTranslation } from "../../../i18n";
import { folderList } from "./folder-summary";

/**
 * Under a global setting: the folders that set it their own way, and with
 * `linked`, the way to their settings. Nothing while no folder does.
 */
export function OverriddenNote({ id, folders, linked = false }: { id: string; folders: string[]; linked?: boolean }) {
  const { t, i18n } = useTranslation();
  if (folders.length === 0) return null;
  return (
    <p id={id} className="mt-1 text-xs text-muted">
      {t("settings.sources.defaults.overridden", {
        count: folders.length,
        folders: folderList(folders, t, i18n.language),
      })}
      {linked && (
        <>
          {" "}
          <span className="whitespace-nowrap">
            {"· "}
            <Link
              to="/settings?section=sources"
              className="inline-flex min-h-touch items-center font-medium text-accent underline-offset-2 hover:underline"
            >
              {t("folderSettings.button")}
            </Link>
          </span>
        </>
      )}
    </p>
  );
}
