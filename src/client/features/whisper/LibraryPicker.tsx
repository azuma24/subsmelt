import { useTranslation } from "../../i18n";
import type { ScannedFile } from "../../types";
import { ActionButton, EmptyHint, SelectionBar, SettingsSection } from "../../ui/primitives";
import { pathMarkerFor, relativeDisplayPath } from "../../ui/file-tree/build";
import { FileTreeView, type FileRowContext, type FolderRowContext } from "../../ui/file-tree/FileTreeView";
import type { TreeExpansion } from "../../ui/file-tree/use-persisted-expansion";
import type { DrillDownState } from "../../ui/file-tree/use-drill-down";
import type { SortBy, SortDir, TreeNode } from "./folderTree";
import { baseName, type FileProgress } from "./whisper-shared";

import { Icon } from "../../ui/Icon";
import { SortControls } from "../../ui/SortControls";
import { RefreshButton } from "../../ui/RefreshButton";

export interface LibraryPickerProps {
  libraryQuery: string;
  onLibraryQueryChange: (value: string) => void;
  hideWithSubtitles: boolean;
  onHideWithSubtitlesChange: (checked: boolean) => void;
  sortBy: SortBy;
  onSortByChange: (value: SortBy) => void;
  sortDir: SortDir;
  onToggleSortDir: () => void;
  onSelectAll: () => void;
  running: boolean;
  /** Library root; file paths are shown relative to it. */
  mediaDir: string;
  visibleFiles: ScannedFile[];
  videoFiles: ScannedFile[];
  isFiltered: boolean;
  isScanFetching: boolean;
  isScanLoading: boolean;
  onRefreshScan: () => unknown;
  selectedVisibleCount: number;
  onClearSelection: () => void;
  onTranscribeSelected: () => Promise<void>;
  downloadsActive: boolean;
  progress: { done: number; total: number } | null;
  onCancelBatch: () => Promise<void>;
  filterActive: boolean;
  tree: TreeNode;
  selected: Set<string>;
  toggleFile: (vp: string) => void;
  toggleFolder: (paths: string[]) => void;
  fileProgress: Record<string, FileProgress>;
  activePath: string | null;
  expansion: TreeExpansion;
  drill: DrillDownState<TreeNode>;
}

/**
 * The "Library" settings section — the primary working surface. Filter/search
 * bar, selection and active batch controls, a flat filtered list when
 * a text filter is active, and the folder-tree view otherwise.
 */
export function LibraryPicker({
  libraryQuery,
  onLibraryQueryChange,
  hideWithSubtitles,
  onHideWithSubtitlesChange,
  sortBy,
  onSortByChange,
  sortDir,
  onToggleSortDir,
  onSelectAll,
  running,
  mediaDir,
  visibleFiles,
  videoFiles,
  isFiltered,
  isScanFetching,
  isScanLoading,
  onRefreshScan,
  selectedVisibleCount,
  onClearSelection,
  onTranscribeSelected,
  downloadsActive,
  progress,
  onCancelBatch,
  filterActive,
  tree,
  selected,
  toggleFile,
  toggleFolder,
  fileProgress,
  activePath,
  expansion,
  drill,
}: LibraryPickerProps) {
  const { t } = useTranslation();

  return (
    <SettingsSection title={t("whisper.pickerTitle")} description={t("whisper.pickerHint")}>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={libraryQuery}
          onChange={(e) => onLibraryQueryChange(e.target.value)}
          placeholder={t("whisper.filterPlaceholder")}
          aria-label={t("whisper.filterPlaceholder")}
          className="min-w-[180px] flex-1 rounded-sm border border-border bg-surface px-3 py-2 text-xs text-text placeholder:text-faint min-h-touch md:min-h-0"
        />
        <label className="flex min-h-touch items-center gap-2 text-xs text-muted md:min-h-0">
          <input
            type="checkbox"
            checked={hideWithSubtitles}
            onChange={(e) => onHideWithSubtitlesChange(e.target.checked)}
            className="h-4 w-4 accent-accent"
          />
          {t("whisper.hideWithSubtitles")}
        </label>
        <SortControls
          sortBy={sortBy}
          sortDir={sortDir}
          onSortByChange={onSortByChange}
          onToggleSortDir={onToggleSortDir}
        />
        <ActionButton variant="ghost" size="sm" onClick={onSelectAll} disabled={running || visibleFiles.length === 0}>
          {t("whisper.selectAll")}
        </ActionButton>
        <RefreshButton
          busy={isScanFetching}
          onClick={() => {
            void onRefreshScan();
          }}
          className="ml-auto"
        />
      </div>

      {isFiltered && (
        <div className="text-xs text-faint">
          {t("whisper.filteredCount", { shown: visibleFiles.length, total: videoFiles.length })}
        </div>
      )}

      <div
        data-testid="primary-content"
        aria-busy={isScanFetching || undefined}
        className="overflow-hidden rounded-md border border-border bg-surface"
      >
        {progress && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-raised px-4 py-3">
            <p role="status" className="text-sm font-medium text-text">
              {t("whisper.transcribingProgress", progress)}
            </p>
            <ActionButton variant="danger" size="sm" onClick={() => void onCancelBatch()}>
              {t("whisper.cancel")}
            </ActionButton>
          </div>
        )}
        <SelectionBar
          count={selectedVisibleCount}
          summaryLabel={t("whisper.selectedSummary", { count: selectedVisibleCount })}
          hintLabel={t("whisper.overwriteHint")}
          clearLabel={t("whisper.clear")}
          onClear={onClearSelection}
        >
          <ActionButton
            variant="primary"
            size="sm"
            onClick={() => {
              void onTranscribeSelected();
            }}
            disabled={running || downloadsActive}
          >
            {t("whisper.transcribeSelected", { count: selectedVisibleCount })}
          </ActionButton>
        </SelectionBar>

        <div className="max-h-[45vh] overflow-y-auto">
          {isScanLoading && <EmptyHint text={t("whisper.scanning")} />}
          {!isScanLoading && videoFiles.length === 0 && <EmptyHint text={t("whisper.noVideos")} />}
          {!isScanLoading && videoFiles.length > 0 && visibleFiles.length === 0 && (
            <EmptyHint text={t("whisper.noMatchingVideos")} />
          )}
          {/* With a text filter, matches from any depth render as one flat
              list labelled by relative path, so hits are unambiguous. */}
          {!isScanLoading &&
            filterActive &&
            tree.allFiles.map((f) => (
              <FileRow
                key={f.videoPath as string}
                file={f}
                padLeftPx={12}
                relPath={relativeDisplayPath(f.videoPath as string, pathMarkerFor(mediaDir))}
                selected={selected}
                toggleFile={toggleFile}
                fileProgress={fileProgress}
                activePath={activePath}
                running={running}
              />
            ))}
          {!isScanLoading && !filterActive && (
            <FileTreeView
              roots={tree.children}
              rootFiles={tree.files}
              expansion={expansion}
              drill={drill}
              homeLabel={t("common.home")}
              fileKey={(f) => f.videoPath as string}
              renderFolderRow={(node, ctx) => (
                <WhisperFolderRow
                  node={node}
                  ctx={ctx}
                  selected={selected}
                  running={running}
                  toggleFolder={toggleFolder}
                />
              )}
              renderFile={(f, ctx: FileRowContext) => (
                <FileRow
                  file={f}
                  padLeftPx={ctx.padLeftPx}
                  selected={selected}
                  toggleFile={toggleFile}
                  fileProgress={fileProgress}
                  activePath={activePath}
                  running={running}
                />
              )}
            />
          )}
        </div>
      </div>
    </SettingsSection>
  );
}

interface FileRowProps {
  file: ScannedFile;
  padLeftPx: number;
  /** When set (filter mode), the row is labelled by relative path, not name. */
  relPath?: string;
  selected: Set<string>;
  toggleFile: (vp: string) => void;
  fileProgress: Record<string, FileProgress>;
  activePath: string | null;
  running: boolean;
}

function FileRow({ file, padLeftPx, relPath, selected, toggleFile, fileProgress, activePath, running }: FileRowProps) {
  const { t } = useTranslation();
  const vp = file.videoPath as string;
  const fp = fileProgress[vp];
  const isActive = activePath === vp;
  const status = fp?.done
    ? t("whisper.statusDone")
    : fp?.cancelled
      ? t("whisper.statusCancelled")
      : fp?.noSpeech
        ? t("whisper.statusNoSpeech")
        : fp?.error
          ? t("whisper.statusError")
          : fp?.phase === "waiting_for_gpu" && fp.pct === undefined
            ? t("whisper.waitingForGpu")
            : typeof fp?.pct === "number"
              ? `${Math.round(fp.pct)}%`
              : "";
  return (
    <label
      className="flex min-h-touch items-center gap-2 px-3 py-2 text-xs text-muted hover:bg-surface-raised"
      style={{ paddingLeft: `${padLeftPx}px` }}
    >
      {/* Selection is frozen mid-batch: the run works from the list captured at
          start, so letting it change would misrepresent what is queued. */}
      <input
        type="checkbox"
        checked={selected.has(vp)}
        disabled={running}
        onChange={() => toggleFile(vp)}
        className="h-4 w-4 accent-accent"
      />
      <span className="truncate">
        <Icon name="video" /> {relPath ?? (file.videoName || baseName(vp))}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-2">
        {status && (
          // The running file is marked with a glyph + weight, not accent colour
          // alone, and announced so it isn't a purely visual distinction.
          <span className={`text-xs ${isActive ? "font-semibold text-accent" : "text-faint"}`}>
            {isActive && <span aria-hidden="true">▶ </span>}
            {isActive && <span className="sr-only">{t("whisper.transcribingNow")} </span>}
            {status}
          </span>
        )}
        {file.subtitles.length > 0 && <span className="text-xs text-faint">{t("whisper.hasSubtitle")}</span>}
      </span>
    </label>
  );
}

interface WhisperFolderRowProps {
  node: TreeNode;
  ctx: FolderRowContext;
  selected: Set<string>;
  running: boolean;
  toggleFolder: (paths: string[]) => void;
}

/**
 * Folder header content for the whisper library tree. Structure (indent,
 * rails, sticky slots, drill-down) comes from FileTreeView; this row only
 * renders the caret/checkbox/name controls at a fixed touch-target height so
 * the sticky offsets in the view hold.
 */
function WhisperFolderRow({ node, ctx, selected, running, toggleFolder }: WhisperFolderRowProps) {
  const { t } = useTranslation();
  const allSel = node.allPaths.length > 0 && node.allPaths.every((p) => selected.has(p));
  const someSel = !allSel && node.allPaths.some((p) => selected.has(p));
  const isDrill = ctx.mode === "drill";
  return (
    <div
      className="flex h-touch items-center gap-3 border-b border-border bg-surface-raised px-3 text-xs font-medium text-text"
      style={{ paddingLeft: `${ctx.padLeftPx}px` }}
    >
      {/* The caret, the checkbox and the name button are three distinct
          controls; each needs a name describing its own action, or a screen
          reader just hears the folder name three times in a row. */}
      {!isDrill && (
        <button
          type="button"
          onClick={ctx.onActivate}
          className="-ms-2 flex h-full w-6 shrink-0 items-center justify-center text-faint"
          aria-label={t("whisper.toggleFolder", { name: node.name })}
          aria-expanded={ctx.open}
        >
          <Icon name={ctx.open ? "chevron-down" : "chevron-right"} />
        </button>
      )}
      <label className="-mx-3 flex size-touch shrink-0 cursor-pointer items-center justify-center">
        <input
          type="checkbox"
          aria-label={t("whisper.selectFolder", { name: node.name })}
          checked={allSel}
          disabled={running}
          ref={(el) => {
            if (el) el.indeterminate = someSel;
          }}
          onChange={() => toggleFolder(node.allPaths)}
          className="h-4 w-4 accent-accent"
        />
      </label>
      <button
        type="button"
        onClick={ctx.onActivate}
        aria-label={
          isDrill ? t("common.openFolder", { name: node.name }) : t("whisper.toggleFolder", { name: node.name })
        }
        aria-expanded={isDrill ? undefined : ctx.open}
        className="flex min-w-0 flex-1 items-center gap-1 self-stretch truncate text-left"
      >
        {/* From depth 2 the sticky stack stops growing, so pinned deep headers
            carry their ancestor path inline instead. */}
        {ctx.ancestorHint && <span className="shrink-0 text-xs font-normal text-faint">{ctx.ancestorHint} /</span>}
        <span className="truncate">
          <Icon name="folder" /> {node.name}
        </span>
        {/* The same words the Library's folder header uses for the same number. */}
        <span className="shrink-0 text-xs text-faint">
          {t("library.folders.videos", { count: node.allPaths.length })}
        </span>
      </button>
      {isDrill && (
        <span aria-hidden="true" className="shrink-0 text-faint">
          ›
        </span>
      )}
    </div>
  );
}
