import { useMemo, useState, type ReactNode } from "react";
import { useFolderTreeQuery } from "../../../hooks";
import { useTranslation } from "../../../i18n";
import { str } from "../../../lib/settings-value";
import { Icon } from "../../../ui/Icon";
import { FolderSettingsDrawer, type FolderSettingsTarget } from "../../folders/FolderSettingsDrawer";
import { useFolderSettings } from "../../folders/folder-model";
import { findFolderNode } from "../../library/folder-scope";
import { EmbeddedFields, useEmbeddedSummary } from "../media-sources/EmbeddedFields";
import { FolderCards } from "../media-sources/FolderCards";
import { FolderDefaults } from "../media-sources/FolderDefaults";
import { folderList } from "../media-sources/folder-summary";
import { parseFolders, toggleExcluded } from "../media-sources/model";
import { ScanProfilesSection } from "../media-sources/ScanProfilesSection";
import { SubfolderSettingsList, subfolderPaths } from "../media-sources/SubfolderSettingsList";
import { useWatcherStatusText, WatcherFields } from "../media-sources/WatcherFields";

interface SourcesSectionProps {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
  saveScan: (value: string) => Promise<string | null>;
}

export function SourcesSection({ settings, updateAndSave, saveScan }: SourcesSectionProps) {
  const { t, i18n } = useTranslation();
  const tree = useFolderTreeQuery();
  const watcherStatus = useWatcherStatusText();
  const embeddedSummary = useEmbeddedSummary(settings);
  const [target, setTarget] = useState<FolderSettingsTarget | null>(null);
  const mediaDir = str(settings._media_dir, "/media");
  const scanExcludeFolders = str(settings.scan_exclude_folders);
  const excluded = useMemo(() => parseFolders(scanExcludeFolders), [scanExcludeFolders]);
  const subfolders = subfolderPaths(useFolderSettings().entries, excluded);
  const toggleScanned = (folder: string) => updateAndSave("scan_exclude_folders", toggleExcluded(excluded, folder));
  const root = tree.data?.root;
  const openFolder = (folder: string) => setTarget({ folder, videoCount: findFolderNode(root, folder)?.counts.videos });

  return (
    <div data-testid="primary-content" className="space-y-4">
      <FolderDefaults settings={settings} updateAndSave={updateAndSave} />
      <FolderCards
        mediaDir={mediaDir}
        tree={tree}
        excluded={excluded}
        onToggleScanned={toggleScanned}
        onOpen={openFolder}
      />
      <div className="divide-y divide-border rounded-md border border-border">
        <MoreGroup title={t("settings.sources.embedded.title")} value={embeddedSummary}>
          <EmbeddedFields settings={settings} updateAndSave={updateAndSave} />
        </MoreGroup>
        <MoreGroup title={t("settings.sources.fileWatcher")} value={watcherStatus}>
          <WatcherFields settings={settings} updateAndSave={updateAndSave} />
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
          <SubfolderSettingsList root={root} excluded={excluded} onOpen={openFolder} />
        </MoreGroup>
        <MoreGroup title={t("settings.sources.scanProfiles")}>
          <ScanProfilesSection
            rawProfiles={str(settings.scan_profiles, "[]")}
            scanExcludeFolders={scanExcludeFolders}
            onProfilesChange={(profiles) => updateAndSave("scan_profiles", profiles)}
            onLoad={(loaded) => updateAndSave("scan_exclude_folders", loaded)}
          />
        </MoreGroup>
      </div>
      <FolderSettingsDrawer
        target={target}
        scan={{ excluded, onToggle: (folder) => saveScan(toggleExcluded(excluded, folder)) }}
        onClose={() => setTarget(null)}
      />
    </div>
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
