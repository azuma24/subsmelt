import { useMemo, useState } from "react";
import { useTranslation } from "../../i18n";
import type { FolderNode } from "../../types";
import { FolderTree, toSettingsTree } from "./media-sources/FolderTree";
import { usePersistedExpansion, type TreeExpansion } from "../../ui/file-tree/use-persisted-expansion";
import { useDrillDown } from "../../ui/file-tree/use-drill-down";
import {
  collectNodePaths,
  filterTree,
  flattenFolderTree,
  serializeFolders,
  toggleExcluded,
  toggleIncluded,
  type ScanScope,
  type ScanScopePatch,
} from "./media-sources/model";
import { useIsMobile } from "../../hooks";

interface MediaSourcesPanelProps {
  mediaDir: string;
  root: FolderNode | undefined;
  scope: ScanScope;
  onScanModeChange: (mode: string) => void;
  onScopeChange: (patch: ScanScopePatch) => void;
}

export function MediaSourcesPanel({ mediaDir, root, scope, onScanModeChange, onScopeChange }: MediaSourcesPanelProps) {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const [folderSearch, setFolderSearch] = useState("");
  const { mode, selected, excluded } = scope;

  const allSubfolders = useMemo(() => (root ? flattenFolderTree(root.children) : []), [root]);
  const visibleTree = useMemo(() => filterTree(root?.children || [], folderSearch), [root, folderSearch]);
  const visibleFolders = useMemo(() => collectNodePaths(visibleTree), [visibleTree]);

  // Expand/collapse is persisted per folder in localStorage (default
  // collapsed), pruned against the full unfiltered tree so a narrower search
  // can't silently discard state. While searching, every visible folder is
  // forced open instead so matches aren't hidden behind a collapsed parent.
  const searchActive = folderSearch.trim().length > 0;
  const persistedExpansion = usePersistedExpansion("mediaSources", allSubfolders);
  const expansion: TreeExpansion = searchActive
    ? { expanded: new Set(visibleFolders), toggleExpand: persistedExpansion.toggleExpand }
    : persistedExpansion;
  const adaptedRoots = useMemo(() => toSettingsTree(visibleTree), [visibleTree]);
  const drill = useDrillDown(adaptedRoots, isMobile && !searchActive);

  const summary = (() => {
    if (allSubfolders.length === 0) return t("settings.sources.summaryNoneDetected", { path: mediaDir });
    if (mode === "recursive") {
      return excluded.length > 0
        ? t("settings.sources.summaryRecursiveWithExclusions", {
            count: allSubfolders.length,
            excluded: excluded.length,
          })
        : t("settings.sources.summaryRecursive", { count: allSubfolders.length });
    }
    if (mode === "root_only") return t("settings.sources.summaryRootOnly", { path: mediaDir });
    if (selected.length === 0) return t("settings.sources.summaryNoneSelected");
    return t("settings.sources.summaryCustom", {
      selected: selected.length,
      excluded: excluded.length,
      total: allSubfolders.length,
    });
  })();

  const scanModeOptions = [
    { value: "recursive", label: t("settings.sources.scanRecursive"), desc: t("settings.sources.scanRecursiveDesc") },
    { value: "root_only", label: t("settings.sources.scanRootOnly"), desc: t("settings.sources.scanRootOnlyDesc") },
    { value: "selected", label: t("settings.sources.scanSelected"), desc: t("settings.sources.scanSelectedDesc") },
  ];

  return (
    <div className="space-y-6">
      <fieldset className="m-0 border-0 p-0">
        <legend className="mb-2 p-0 text-xs font-medium text-muted">{t("settings.sources.scanMode")}</legend>
        {scanModeOptions.map((opt) => (
          <label
            key={opt.value}
            className={`mb-2 flex cursor-pointer items-start gap-3 rounded-sm border px-3 py-2 transition-colors ${mode === opt.value ? "border-accent-line bg-accent-soft" : "border-border bg-surface-raised"}`}
          >
            <input
              type="radio"
              name="scan_mode"
              value={opt.value}
              checked={mode === opt.value}
              onChange={(e) => onScanModeChange(e.target.value)}
              className="mt-1 accent-accent"
            />
            <div>
              <div className="text-sm text-text">{opt.label}</div>
              <p className="text-xs text-faint">{opt.desc}</p>
            </div>
          </label>
        ))}
      </fieldset>

      {allSubfolders.length > 0 && (
        <div className="rounded-sm border border-border bg-surface-raised p-3">
          <div className="mb-3 flex flex-col gap-2 md:flex-row md:items-center">
            <input
              value={folderSearch}
              onChange={(e) => setFolderSearch(e.target.value)}
              placeholder={t("settings.sources.folderSearchPlaceholder")}
              aria-label={t("settings.sources.folderSearchPlaceholder")}
              className="min-w-0 flex-1 rounded-sm border border-border bg-surface px-3 py-2 text-xs text-text focus:border-accent min-h-touch md:min-h-0"
            />
            {mode === "selected" && (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => onScopeChange({ scan_folders: serializeFolders([...selected, ...visibleFolders]) })}
                  className="rounded-sm border border-border bg-surface-highlight px-3 py-2 text-xs text-muted hover:text-text"
                >
                  {t("settings.sources.selectVisibleFolders")}
                </button>
                <button
                  type="button"
                  onClick={() => onScopeChange({ scan_folders: "" })}
                  className="rounded-sm border border-border bg-surface-highlight px-3 py-2 text-xs text-muted hover:text-text"
                >
                  {t("settings.sources.clearSelectedFolders")}
                </button>
                {excluded.length > 0 && (
                  <button
                    type="button"
                    onClick={() => onScopeChange({ scan_exclude_folders: "" })}
                    className="rounded-sm border border-border bg-surface-highlight px-3 py-2 text-xs text-muted hover:text-text"
                  >
                    {t("settings.sources.clearExcludedFolders")}
                  </button>
                )}
              </div>
            )}
          </div>

          {visibleTree.length === 0 ? (
            <p className="text-xs text-faint">{t("settings.sources.noFoldersMatch")}</p>
          ) : (
            <div
              className={`${isMobile ? "max-h-80" : "max-h-96"} overflow-y-auto rounded-sm border border-border bg-surface p-2`}
            >
              <FolderTree
                nodes={adaptedRoots}
                mediaDir={mediaDir}
                mode={mode}
                selected={selected}
                excluded={excluded}
                expansion={expansion}
                drill={drill}
                onToggleIncluded={(folder) => onScopeChange(toggleIncluded(scope, folder))}
                onToggleExcluded={(folder) => onScopeChange(toggleExcluded(scope, folder))}
              />
            </div>
          )}
        </div>
      )}

      <div className="rounded-sm border border-border bg-surface-raised px-3 py-3">
        <div className="text-xs uppercase tracking-wide text-faint">{t("settings.sources.scanSummary")}</div>
        <div className="mt-1 text-sm text-muted">{summary}</div>
      </div>

      <details className="rounded-sm border border-border bg-surface-raised p-3">
        <summary className="min-h-touch cursor-pointer py-3 text-xs text-muted hover:text-text md:min-h-0 md:py-0">
          {t("settings.sources.helpTitle")}
        </summary>
        <p className="mt-2 whitespace-pre-line text-xs leading-relaxed text-faint">
          {t("settings.sources.helpBody", { path: mediaDir })}
        </p>
      </details>
    </div>
  );
}
