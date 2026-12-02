import { useTranslation } from "../../../i18n";
import type { FolderNode } from "../../../types";
import { FileTreeView, type FolderRowContext } from "../../../ui/file-tree/FileTreeView";
import type { TreeExpansion } from "../../../ui/file-tree/use-persisted-expansion";
import type { DrillDownState } from "../../../ui/file-tree/use-drill-down";
import { hasDescendant, pathMatchesScope, type ScanMode } from "./model";
import { Icon } from "../../../ui/Icon";

/**
 * FolderNode carries no `files` field (Settings folders have no per-file
 * rows), but FileTreeView's generic shell requires one on every node. This
 * adapts the API tree once, immutably, into the shape FileTreeView needs.
 */
export type SettingsTreeNode = Omit<FolderNode, "children"> & {
  children: SettingsTreeNode[];
  files: never[];
};

export function toSettingsTree(nodes: FolderNode[]): SettingsTreeNode[] {
  return nodes.map((node) => ({ ...node, children: toSettingsTree(node.children), files: [] }));
}

/** Everything a row needs that is identical for every row in the tree. */
interface FolderTreeRowSharedProps {
  mediaDir: string;
  mode: ScanMode;
  selected: string[];
  excluded: string[];
  onToggleIncluded: (folder: string) => void;
  onToggleExcluded: (folder: string) => void;
}

export interface FolderTreeProps extends FolderTreeRowSharedProps {
  nodes: SettingsTreeNode[];
  expansion: TreeExpansion;
  drill: DrillDownState<SettingsTreeNode>;
}

export function FolderTree({ nodes, expansion, drill, ...rowProps }: FolderTreeProps) {
  const { t } = useTranslation();
  return (
    <FileTreeView
      sticky={false}
      roots={nodes}
      rootFiles={[]}
      expansion={expansion}
      drill={drill}
      homeLabel={t("common.home")}
      fileKey={() => ""}
      renderFile={() => null}
      renderFolderRow={(node, ctx) => <FolderTreeRow node={node} ctx={ctx} {...rowProps} />}
    />
  );
}

function FolderTreeRow({
  node,
  ctx,
  mediaDir,
  mode,
  selected,
  excluded,
  onToggleIncluded,
  onToggleExcluded,
}: FolderTreeRowSharedProps & { node: SettingsTreeNode; ctx: FolderRowContext }) {
  const { t } = useTranslation();
  const hasChildren = node.children.length > 0;
  const isDrill = ctx.mode === "drill";
  const ownSelected = selected.includes(node.path);
  const included = mode === "recursive" || pathMatchesScope(node.path, selected);
  const excludedHere = pathMatchesScope(node.path, excluded);
  const selectedDescendant = hasDescendant(node.path, selected);
  const excludedDescendant = hasDescendant(node.path, excluded);
  const interactive = mode === "selected";
  const checked = included && !excludedHere;
  const mixed = (ownSelected && excludedDescendant) || (!ownSelected && selectedDescendant);

  const body = (
    <>
      <div className="truncate text-xs font-medium text-text">
        {ctx.ancestorHint && <span className="text-xs font-normal text-faint">{ctx.ancestorHint} / </span>}
        {node.name}
      </div>
      <div className="truncate font-mono text-xs text-faint">
        {mediaDir}/{node.path}
      </div>
      <div className="mt-1 flex flex-wrap gap-1 whitespace-nowrap text-xs text-muted">
        <span className="rounded-full border border-border bg-surface px-2 py-1">
          {t("settings.sources.folderCountVideos", { count: node.counts.videos })}
        </span>
        <span className="rounded-full border border-border bg-surface px-2 py-1">
          {t("settings.sources.folderCountSubtitles", { count: node.counts.subtitles })}
        </span>
        {node.counts.pendingJobs > 0 && (
          <span className="rounded-full border border-warning-line bg-warning-soft px-2 py-1 text-warning">
            {t("settings.sources.folderCountPending", { count: node.counts.pendingJobs })}
          </span>
        )}
        {node.counts.completeJobs > 0 && (
          <span className="rounded-full border border-success-line bg-success-soft px-2 py-1 text-success">
            {t("settings.sources.folderCountComplete", { count: node.counts.completeJobs })}
          </span>
        )}
        {node.counts.errorJobs > 0 && (
          <span className="rounded-full border border-danger-line bg-danger-soft px-2 py-1 text-danger">
            {t("settings.sources.folderCountErrors", { count: node.counts.errorJobs })}
          </span>
        )}
      </div>
    </>
  );

  return (
    <div
      className={`mb-1 flex items-center gap-2 rounded-sm border px-2 py-2 transition-colors ${
        excludedHere
          ? "border-danger-line bg-danger-soft"
          : checked
            ? "border-accent-line bg-accent-soft"
            : "border-border-subtle bg-surface-highlight"
      }`}
      style={{ paddingLeft: `${ctx.padLeftPx}px` }}
    >
      {!isDrill && (
        <button
          type="button"
          onClick={ctx.onActivate}
          disabled={!hasChildren}
          className="h-6 min-h-touch w-6 shrink-0 rounded-sm text-xs text-faint hover:bg-surface-raised disabled:opacity-20 md:min-h-0"
          aria-label={ctx.open ? t("settings.sources.collapseFolder") : t("settings.sources.expandFolder")}
        >
          {hasChildren && <Icon name={ctx.open ? "chevron-down" : "chevron-right"} />}
        </button>
      )}
      {interactive && (
        <input
          type="checkbox"
          checked={checked}
          aria-label={node.name}
          ref={(el) => {
            if (el) el.indeterminate = mixed;
          }}
          onChange={() => onToggleIncluded(node.path)}
          className="h-4 w-4 shrink-0 accent-accent"
        />
      )}
      {isDrill && hasChildren ? (
        <button
          type="button"
          onClick={ctx.onActivate}
          aria-label={t("common.openFolder", { name: node.name })}
          className="min-w-0 flex-1 text-left"
        >
          {body}
        </button>
      ) : (
        <div className="min-w-0 flex-1">{body}</div>
      )}
      <span
        className={`shrink-0 rounded-full px-2 py-1 text-xs font-semibold ${
          excludedHere ? "bg-danger-soft text-danger" : checked ? "bg-accent-soft text-accent" : "bg-surface text-faint"
        }`}
      >
        {excludedHere
          ? t("settings.sources.excludedBadge")
          : checked
            ? t("settings.sources.includedBadge")
            : t("settings.sources.notIncludedBadge")}
      </span>
      {interactive && (checked || excludedHere) && (
        <button
          type="button"
          onClick={() => onToggleExcluded(node.path)}
          className={`rounded-sm px-2 py-1 text-xs font-medium ${
            excludedHere
              ? "bg-surface-highlight text-muted hover:text-text"
              : "bg-danger-soft text-danger hover:brightness-110"
          }`}
        >
          {excludedHere ? t("settings.sources.allowFolder") : t("settings.sources.excludeFolder")}
        </button>
      )}
      {isDrill && hasChildren && (
        <span aria-hidden="true" className="shrink-0 text-faint">
          ›
        </span>
      )}
    </div>
  );
}
