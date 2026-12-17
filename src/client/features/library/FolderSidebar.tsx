import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../i18n";
import { useScanHoldQuery } from "../../hooks";
import { useFolderSettings } from "../folders/folder-model";
import type { FolderNode } from "../../types";
import { Icon, type IconName } from "../../ui/Icon";
import { findFolderNode, folderTrail, statsFor, type FolderStats } from "./folder-scope";

const OPEN_KEY = "subsmelt.library.folders.open";
const PINNED_KEY = "subsmelt.library.folders.pinned";

function readList(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function writeList(key: string, values: Iterable<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...values]));
  } catch {
    // Private mode or storage off: the choice lasts for this page only.
  }
}

/** Every folder in the tree by its path, for the header and the pinned list. */
export function indexFolders(
  nodes: readonly FolderNode[],
  out = new Map<string, FolderNode>(),
): Map<string, FolderNode> {
  for (const node of nodes) {
    out.set(node.path, node);
    indexFolders(node.children, out);
  }
  return out;
}

/** The tree without the folder at `path`, wherever it sits. */
function withoutFolder(nodes: readonly FolderNode[], path: string): FolderNode[] {
  return nodes
    .filter((node) => node.path !== path)
    .map((node) =>
      path.startsWith(`${node.path}/`) ? { ...node, children: withoutFolder(node.children, path) } : node,
    );
}

/** The tree with `folder` last among the children of its nearest folder in the tree, so it counts inside it. */
function withFolderLast(nodes: readonly FolderNode[], folder: FolderNode): FolderNode[] {
  const parent = nodes.find((node) => folder.path.startsWith(`${node.path}/`));
  if (!parent) return [...nodes, folder];
  return nodes.map((node) => (node === parent ? { ...node, children: withFolderLast(node.children, folder) } : node));
}

const NO_COUNTS = { videos: 0, subtitles: 0, pendingJobs: 0, completeJobs: 0, errorJobs: 0 };

interface FolderTreeProps {
  root: FolderNode;
  /** Selected folder path, or empty for the whole library. */
  selected: string;
  /** Per-folder totals from the Library's own rows (see folderStats); undefined until the files are known. */
  stats: ReadonlyMap<string, FolderStats> | undefined;
  onSelect: (folder: string) => void;
  /**
   * The YouTube download folder, media-relative. The library scan skips it, so
   * the media tree may not list it while its files come in through their jobs:
   * it gets an entry of its own, under its own name. "" when there is none.
   */
  youtubeFolder: string;
}

type FolderTag = "new" | "newOnly";

function useFolderTags(): (path: string) => FolderTag | undefined {
  const hold = useScanHoldQuery().data;
  const folders = useFolderSettings();
  const waiting = new Set(
    (hold?.folders ?? []).filter((folder) => folder.reason === "new_folder").map((folder) => folder.folder),
  );
  return (path) => (waiting.has(path) ? "new" : folders.own(path)?.automation === "new_only" ? "newOnly" : undefined);
}

/**
 * The Library's folders as a tree: each with its file count and a red dot
 * when a translation in it failed. Picking a folder shows it with its
 * subfolders. Which branches are open and which folders are pinned are
 * remembered in this browser.
 */
export function FolderTree({ root, selected, stats, onSelect, youtubeFolder }: FolderTreeProps) {
  const { t } = useTranslation();
  const tagFor = useFolderTags();
  const [open, setOpen] = useState<Set<string>>(() => new Set(readList(OPEN_KEY)));
  const [pinned, setPinned] = useState<string[]>(() => readList(PINNED_KEY));
  const byPath = useMemo(() => indexFolders(root.children), [root]);

  // The selected folder is always visible: its ancestors open with it (a link, a breadcrumb click).
  useEffect(() => {
    if (selected === "") return;
    const ancestors = folderTrail(selected).slice(0, -1);
    if (ancestors.every((a) => open.has(a))) return;
    setOpen((current) => {
      const next = new Set([...current, ...ancestors]);
      writeList(OPEN_KEY, next);
      return next;
    });
  }, [selected, open]);

  const toggleOpen = (path: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      writeList(OPEN_KEY, next);
      return next;
    });
  const togglePin = (path: string) =>
    setPinned((current) => {
      const next = current.includes(path) ? current.filter((p) => p !== path) : [...current, path];
      writeList(PINNED_KEY, next);
      return next;
    });

  const livePins = pinned.filter((p) => byPath.has(p));
  // The media tree lists the download folder only once it exists on disk; its files may come in through their jobs first.
  const youtubeNode =
    youtubeFolder === ""
      ? undefined
      : (findFolderNode(root, youtubeFolder) ??
        (stats && statsFor(stats, youtubeFolder).files > 0
          ? { name: youtubeFolder, path: youtubeFolder, counts: NO_COUNTS, children: [] }
          : undefined));
  const folders = youtubeNode
    ? withFolderLast(withoutFolder(root.children, youtubeFolder), {
        ...youtubeNode,
        name: t("library.folders.youtube"),
      })
    : root.children;

  return (
    <nav aria-label={t("library.folders.title")} className="space-y-3 text-sm">
      <ul>
        <Row
          label={t("library.folders.all")}
          count={stats && statsFor(stats, "").files}
          errors={stats ? statsFor(stats, "").errors : 0}
          depth={0}
          selected={selected === ""}
          onSelect={() => onSelect("")}
        />
      </ul>
      {livePins.length > 0 && (
        <div>
          <h3 className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-faint">
            {t("library.folders.pinned")}
          </h3>
          <ul>
            {livePins.map((path) => {
              return (
                <Row
                  key={path}
                  label={path}
                  count={stats && statsFor(stats, path).files}
                  errors={stats ? statsFor(stats, path).errors : 0}
                  depth={0}
                  selected={selected === path}
                  onSelect={() => onSelect(path)}
                  pinned
                  onTogglePin={() => togglePin(path)}
                />
              );
            })}
          </ul>
        </div>
      )}
      <div>
        <h3 className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-faint">
          {t("library.folders.title")}
        </h3>
        {folders.length === 0 ? (
          <p className="px-2 text-xs text-faint">{t("library.folders.none")}</p>
        ) : (
          <ul>
            {folders.map((node) => (
              <Branch
                key={node.path}
                node={node}
                youtubeFolder={youtubeFolder}
                depth={0}
                selected={selected}
                stats={stats}
                open={open}
                pinned={pinned}
                onSelect={onSelect}
                onToggleOpen={toggleOpen}
                onTogglePin={togglePin}
                tagFor={tagFor}
              />
            ))}
          </ul>
        )}
      </div>
    </nav>
  );
}

function Branch({
  node,
  youtubeFolder,
  depth,
  selected,
  stats,
  open,
  pinned,
  onSelect,
  onToggleOpen,
  onTogglePin,
  tagFor,
}: {
  tagFor: (path: string) => FolderTag | undefined;
  node: FolderNode;
  /** The YouTube download folder, which shows the YouTube icon in place of a folder. */
  youtubeFolder: string;
  depth: number;
  selected: string;
  stats: ReadonlyMap<string, FolderStats> | undefined;
  open: ReadonlySet<string>;
  pinned: readonly string[];
  onSelect: (folder: string) => void;
  onToggleOpen: (path: string) => void;
  onTogglePin: (path: string) => void;
}) {
  const expanded = open.has(node.path);
  return (
    <>
      <Row
        label={node.name}
        title={node.path}
        icon={node.path === youtubeFolder ? "youtube" : undefined}
        count={stats && statsFor(stats, node.path).files}
        errors={stats ? statsFor(stats, node.path).errors : 0}
        depth={depth}
        selected={selected === node.path}
        onSelect={() => onSelect(node.path)}
        expanded={node.children.length ? expanded : undefined}
        onToggleOpen={() => onToggleOpen(node.path)}
        pinned={pinned.includes(node.path)}
        onTogglePin={() => onTogglePin(node.path)}
        tag={tagFor(node.path)}
      />
      {expanded &&
        node.children.map((child) => (
          <Branch
            key={child.path}
            node={child}
            youtubeFolder={youtubeFolder}
            depth={depth + 1}
            selected={selected}
            stats={stats}
            open={open}
            pinned={pinned}
            onSelect={onSelect}
            onToggleOpen={onToggleOpen}
            onTogglePin={onTogglePin}
            tagFor={tagFor}
          />
        ))}
    </>
  );
}

function Row({
  label,
  title,
  icon,
  count,
  errors,
  depth,
  selected,
  onSelect,
  expanded,
  onToggleOpen,
  pinned,
  onTogglePin,
  tag,
}: {
  tag?: FolderTag;
  label: string;
  title?: string;
  icon?: IconName;
  count: number | undefined;
  errors: number;
  depth: number;
  selected: boolean;
  onSelect: () => void;
  /** Undefined for a folder with no subfolders. */
  expanded?: boolean;
  onToggleOpen?: () => void;
  pinned?: boolean;
  onTogglePin?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <li
      className={`group relative flex items-center gap-1 rounded-sm pr-1 ${selected ? "bg-accent-soft text-accent" : "text-text hover:bg-surface-raised focus-within:bg-surface-raised"}`}
      style={{ paddingLeft: `${depth * 14 + 2}px` }}
    >
      {expanded === undefined ? (
        <span className="w-6 shrink-0" />
      ) : (
        <button
          type="button"
          onClick={onToggleOpen}
          aria-expanded={expanded}
          aria-label={t(expanded ? "library.folders.collapse" : "library.folders.expand", { folder: label })}
          className="inline-flex h-7 w-6 shrink-0 items-center justify-center rounded-sm text-faint hover:text-text"
        >
          <Icon name={expanded ? "chevron-down" : "chevron-right"} size={16} />
        </button>
      )}
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? "true" : undefined}
        title={title ?? label}
        // Room for the pin button while it shows, so it sits beside the count instead of over it.
        className={`flex min-h-[32px] min-w-0 flex-1 items-center gap-2 py-1 text-left ${onTogglePin ? "@min-[181px]:group-hover:pr-6 @min-[181px]:group-focus-within:pr-6" : ""}`}
      >
        <Icon
          name={icon ?? (expanded ? "folder-open" : "folder")}
          size={16}
          className="shrink-0 text-faint @max-[140px]:hidden"
        />
        <span className={`min-w-0 flex-1 truncate ${selected ? "font-medium" : ""}`}>{label}</span>
        {pinned && <Icon name="pinned" size={16} className="shrink-0 text-accent" />}
        {tag && (
          <span
            className={`shrink-0 rounded-full px-2 text-xs ${tag === "new" ? "bg-warning-soft text-warning" : "border border-accent-line text-accent"}`}
          >
            {t(tag === "new" ? "library.folders.tagNew" : "library.folders.tagNewOnly")}
          </span>
        )}
        {errors > 0 && (
          <span
            title={t("library.folders.errors", { count: errors })}
            className="h-2 w-2 shrink-0 rounded-full bg-danger"
          >
            <span className="sr-only">{t("library.folders.errors", { count: errors })}</span>
          </span>
        )}
        {count !== undefined && (
          <span className="shrink-0 font-mono text-xs tabular-nums text-faint @max-[180px]:hidden">{count}</span>
        )}
      </button>
      {onTogglePin && (
        <button
          type="button"
          onClick={onTogglePin}
          aria-pressed={pinned}
          aria-label={t(pinned ? "library.folders.unpin" : "library.folders.pin", { folder: label })}
          // Shown only on hover or focus, so no row keeps an empty space for it beside the name.
          className={`absolute right-1 inline-flex h-7 w-6 items-center justify-center rounded-sm bg-inherit opacity-0 hover:text-text focus:opacity-100 group-hover:opacity-100 @max-[180px]:hidden ${pinned ? "text-accent" : "text-faint"}`}
        >
          <Icon name="pinned" size={16} />
        </button>
      )}
    </li>
  );
}
