import { useId, useState } from "react";
import type { FolderSettingsEntry } from "../../../../shared/folder-settings";
import type { FolderNode } from "../../../../shared/scan";
import { useTranslation } from "../../../i18n";
import { getErrorMessage } from "../../../lib";
import { useFolderSettings } from "../../folders/folder-model";
import { labelCls } from "../sections/shared";
import { SECONDARY_BUTTON, SELECT } from "./controls";
import { folderName, ownFolderTags } from "./folder-summary";
import { flattenFolderTree } from "./model";

const isSubfolder = (path: string) => path === "" || path.includes("/");

/** Folders below the top level that differ from their parent: own settings, or skipped by the scan. */
export function subfolderPaths(entries: FolderSettingsEntry[], excluded: string[]): string[] {
  const own = entries.map((entry) => entry.path).filter(isSubfolder);
  return [...own, ...excluded.filter((path) => isSubfolder(path) && !own.includes(path))];
}

export function SubfolderSettingsList({
  root,
  excluded,
  onOpen,
}: {
  root: FolderNode | undefined;
  excluded: string[];
  onOpen: (folder: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const pickerId = useId();
  const folders = useFolderSettings();
  const [picked, setPicked] = useState("");
  const paths = subfolderPaths(folders.entries, excluded);
  const options = ["", ...(root ? flattenFolderTree(root.children) : [])];

  return (
    <div className="space-y-4">
      {folders.error ? (
        <p role="alert" className="text-sm text-danger">
          {t("folderSettings.loadFailed", { message: getErrorMessage(folders.error) })}
        </p>
      ) : paths.length === 0 ? (
        <p className="text-sm text-muted">{t("settings.sources.subfolders.none")}</p>
      ) : (
        <ul className="divide-y divide-border rounded-sm border border-border">
          {paths.map((path) => {
            const record = folders.own(path);
            const labels = [
              ...(excluded.includes(path) ? [t("settings.sources.subfolders.notScanned")] : []),
              ...(record ? ownFolderTags(record, folders.tasks, t, i18n.language).map((tag) => tag.label) : []),
            ];
            return (
              <SubfolderRow
                key={path}
                name={folderName(path, t)}
                summary={labels.join(" · ") || t("settings.sources.cards.followsGlobal")}
                onOpen={() => onOpen(path)}
              />
            );
          })}
        </ul>
      )}
      <div className="flex flex-col gap-2 md:flex-row md:items-end">
        <div className="min-w-0 flex-1">
          <label htmlFor={pickerId} className={labelCls}>
            {t("settings.sources.subfolders.pick")}
          </label>
          <select id={pickerId} value={picked} onChange={(event) => setPicked(event.target.value)} className={SELECT}>
            {options.map((path) => (
              <option key={path} value={path}>
                {folderName(path, t)}
              </option>
            ))}
          </select>
        </div>
        <button type="button" onClick={() => onOpen(picked)} className={SECONDARY_BUTTON}>
          {t("settings.sources.subfolders.open")}
        </button>
      </div>
    </div>
  );
}

function SubfolderRow({ name, summary, onOpen }: { name: string; summary: string; onOpen: () => void }) {
  const { t } = useTranslation();
  const nameId = useId();
  return (
    <li className="flex flex-col gap-2 px-3 py-3 md:flex-row md:items-center md:justify-between">
      <div className="min-w-0">
        <p id={nameId} className="break-words text-sm font-medium text-text">
          <bdi>{name}</bdi>
        </p>
        <p className="text-xs text-muted">{summary}</p>
      </div>
      <button type="button" onClick={onOpen} aria-describedby={nameId} className={SECONDARY_BUTTON}>
        {t("folderSettings.button")}
      </button>
    </li>
  );
}
