import { useMemo, useState, type ReactNode } from "react";
import { useFolderTreeQuery } from "../../../hooks";
import { useTranslation } from "../../../i18n";
import { str } from "../../../lib/settings-value";
import { Icon } from "../../../ui/Icon";
import { FolderSettingsDrawer, type FolderSettingsTarget } from "../../folders/FolderSettingsDrawer";
import { useFolderSettings } from "../../folders/folder-model";
import { findFolderNode } from "../../library/folder-scope";
import { MediaSourcesPanel } from "../MediaSourcesPanel";
import { FolderCards } from "../media-sources/FolderCards";
import { FolderDefaults } from "../media-sources/FolderDefaults";
import { folderList } from "../media-sources/folder-summary";
import { parseScanScope, toggleScanned } from "../media-sources/model";
import { ScanProfilesSection } from "../media-sources/ScanProfilesSection";
import { SubfolderSettingsList, subfolderRecords } from "../media-sources/SubfolderSettingsList";
import { useWatcherStatusText, WatcherFields } from "../media-sources/WatcherFields";
import { NotificationsFields } from "./NotificationsFields";

interface SourcesSectionProps {
  settings: Record<string, unknown>;
  update: (key: string, value: unknown) => void;
  updateAndSave: (key: string, value: unknown) => void;
  updateManyAndSave: (updates: Record<string, unknown>) => void;
  updateAndSaveDebounced: (key: string, value: unknown) => void;
  onNotificationTest: () => void;
  testingNotification: boolean;
  notificationTestResult: { ok: boolean; message: string } | null;
}

export function SourcesSection({
  settings,
  update,
  updateAndSave,
  updateManyAndSave,
  updateAndSaveDebounced,
  onNotificationTest,
  testingNotification,
  notificationTestResult,
}: SourcesSectionProps) {
  const { t, i18n } = useTranslation();
  const tree = useFolderTreeQuery();
  const watcherStatus = useWatcherStatusText();
  const subfolders = subfolderRecords(useFolderSettings().entries).map((record) => record.path);
  const [target, setTarget] = useState<FolderSettingsTarget | null>(null);
  const mediaDir = str(settings._media_dir, "/media");
  const scanMode = str(settings.scan_mode, "recursive");
  const scanFolders = str(settings.scan_folders);
  const scanExcludeFolders = str(settings.scan_exclude_folders);
  const scope = useMemo(
    () => parseScanScope(scanMode, scanFolders, scanExcludeFolders),
    [scanMode, scanFolders, scanExcludeFolders],
  );
  const root = tree.data?.root;
  const openFolder = (folder: string) => setTarget({ folder, videoCount: findFolderNode(root, folder)?.counts.videos });

  return (
    <>
      <FolderDefaults
        settings={settings}
        updateAndSave={updateAndSave}
        updateAndSaveDebounced={updateAndSaveDebounced}
      />
      <FolderCards
        mediaDir={mediaDir}
        tree={tree}
        scope={scope}
        onToggleScanned={(folder) => updateManyAndSave(toggleScanned(scope, folder))}
        onOpen={openFolder}
      />
      <div className="divide-y divide-border rounded-md border border-border">
        <MoreGroup title={t("settings.sources.scanMode")} value={t(`settings.sources.profileMode.${scope.mode}`)}>
          <MediaSourcesPanel
            mediaDir={mediaDir}
            root={root}
            scope={scope}
            onScanModeChange={(mode) => updateAndSave("scan_mode", mode)}
            onScopeChange={updateManyAndSave}
          />
        </MoreGroup>
        <MoreGroup title={t("settings.sources.fileWatcher")} value={watcherStatus}>
          <WatcherFields settings={settings} update={update} updateAndSave={updateAndSave} />
        </MoreGroup>
        <MoreGroup
          title={t("settings.sources.subfolders.title")}
          value={
            subfolders.length === 0
              ? t("settings.sources.subfolders.summaryNone")
              : t("settings.sources.subfolders.summary", {
                  n: subfolders.length,
                  folders: folderList(subfolders, t, i18n.language),
                })
          }
        >
          <SubfolderSettingsList root={root} onOpen={openFolder} />
        </MoreGroup>
        <MoreGroup title={t("settings.sources.scanProfiles")}>
          <ScanProfilesSection
            rawProfiles={str(settings.scan_profiles, "[]")}
            current={{ scanMode: scope.mode, scanFolders, scanExcludeFolders }}
            onProfilesChange={(profiles) => updateAndSave("scan_profiles", profiles)}
            onLoad={(loaded) =>
              updateManyAndSave({
                scan_mode: loaded.scanMode,
                scan_folders: loaded.scanFolders,
                scan_exclude_folders: loaded.scanExcludeFolders,
              })
            }
          />
        </MoreGroup>
      </div>
      <NotificationsFields
        settings={settings}
        updateAndSave={updateAndSave}
        updateAndSaveDebounced={updateAndSaveDebounced}
        onTest={onNotificationTest}
        testing={testingNotification}
        testResult={notificationTestResult}
      />
      <FolderSettingsDrawer target={target} onClose={() => setTarget(null)} />
    </>
  );
}

function MoreGroup({ title, value, children }: { title: string; value?: string; children: ReactNode }) {
  return (
    <details name="sources-more" className="group">
      <summary className="flex min-h-touch cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm hover:bg-surface-raised [&::-webkit-details-marker]:hidden">
        <Icon name="chevron-right" className="text-muted transition-transform duration-fast group-open:rotate-90" />
        <span className="font-medium text-text">{title}</span>
        {value && <span className="min-w-0 truncate text-muted">· {value}</span>}
      </summary>
      <div className="px-4 pt-1 pb-4">{children}</div>
    </details>
  );
}
