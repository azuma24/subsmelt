import { useId, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { FolderSettingsEntry } from "../../../../shared/folder-settings";
import type { FolderNode } from "../../../../shared/scan";
import { useFolderSettingsQuery, useScanHoldQuery } from "../../../hooks";
import { useTranslation } from "../../../i18n";
import { getErrorMessage } from "../../../lib";
import { Icon } from "../../../ui/Icon";
import { useSwitchPolyfill } from "../../../ui/use-switch-polyfill";
import { useFolderSettings } from "../../folders/folder-model";
import { SECONDARY_BUTTON } from "./controls";
import { folderList, ownFolderTags } from "./folder-summary";
import { hasDescendant, isScanned, type ScanScope } from "./model";

const MAX_PLAIN_CARDS = 6;

const CHOOSE_BUTTON =
  "inline-flex min-h-touch shrink-0 items-center justify-center rounded-sm bg-warning px-4 text-sm font-semibold text-accent-text transition-colors hover:brightness-110";
const TEXT_BUTTON = "inline-flex min-h-touch items-center font-medium text-accent hover:underline";
const TAG = "rounded-full px-3 py-1 text-xs font-medium";

interface FolderCardsProps {
  mediaDir: string;
  tree: UseQueryResult<{ root: FolderNode }>;
  scope: ScanScope;
  onToggleScanned: (folder: string) => void;
  onOpen: (folder: string) => void;
}

export function FolderCards({ mediaDir, tree, scope, onToggleScanned, onOpen }: FolderCardsProps) {
  const { t, i18n } = useTranslation();
  useSwitchPolyfill();
  const headingId = useId();
  const folders = useFolderSettings();
  const folderSettingsQuery = useFolderSettingsQuery();
  const hold = useScanHoldQuery().data;
  const [showAll, setShowAll] = useState(false);

  const nodes = tree.data?.root.children ?? [];
  const undecided = new Set(
    (hold?.folders ?? []).filter((held) => held.reason === "new_folder").map((held) => held.folder),
  );
  const standsOut = (node: FolderNode) => undecided.has(node.path) || folders.own(node.path) !== undefined;
  const plain = nodes.filter((node) => !standsOut(node));
  const collapsible = plain.length > 0 && (plain.length < nodes.length || plain.length > MAX_PLAIN_CARDS);
  const collapsed = collapsible && !showAll;
  const shown = collapsed ? nodes.filter(standsOut) : nodes;
  const loadError = tree.error ?? folders.error;

  const retry = () => {
    if (tree.error) void tree.refetch();
    if (folders.error) void folderSettingsQuery.refetch();
  };

  const body = (() => {
    if (tree.isPending || folders.isLoading) return <CardSkeletons />;
    if (loadError) {
      const message = tree.error
        ? t("settings.sources.cards.loadFailed", { message: getErrorMessage(tree.error) })
        : t("folderSettings.loadFailed", { message: getErrorMessage(folders.error) });
      return (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-danger-line bg-danger-soft p-4"
        >
          <p className="min-w-0 flex-1 text-sm text-text">{message}</p>
          <button type="button" onClick={retry} className={SECONDARY_BUTTON}>
            {t("errors.retry")}
          </button>
        </div>
      );
    }
    if (nodes.length === 0) {
      return (
        <div className="space-y-2 rounded-md border border-dashed border-border p-6">
          <p className="text-sm font-medium text-text">
            {t("settings.sources.summaryNoneDetected", { path: mediaDir })}
          </p>
          <p className="text-xs text-muted">{t("settings.sources.cards.emptyPurpose")}</p>
          <button type="button" onClick={() => void tree.refetch()} className={SECONDARY_BUTTON}>
            {t("settings.sources.cards.refresh")}
          </button>
        </div>
      );
    }
    return (
      <>
        {shown.length > 0 && (
          <ul className="space-y-3">
            {shown.map((node) => (
              <FolderCard
                key={node.path}
                node={node}
                mediaDir={mediaDir}
                record={folders.own(node.path)}
                undecided={undecided.has(node.path)}
                scope={scope}
                onToggleScanned={() => onToggleScanned(node.path)}
                onOpen={() => onOpen(node.path)}
              />
            ))}
          </ul>
        )}
        {collapsible && (
          <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted">
            {collapsed && (
              <span>
                {t("settings.sources.cards.followGlobal", {
                  count: plain.length,
                  folders: folderList(
                    plain.map((node) => node.path),
                    t,
                    i18n.language,
                  ),
                })}
              </span>
            )}
            <button
              type="button"
              aria-expanded={!collapsed}
              onClick={() => setShowAll(collapsed)}
              className={`${TEXT_BUTTON} text-sm`}
            >
              {collapsed
                ? t("settings.sources.cards.showAll", { count: nodes.length })
                : t("settings.sources.cards.showFewer")}
            </button>
          </p>
        )}
      </>
    );
  })();

  return (
    <section aria-labelledby={headingId} aria-busy={tree.isPending} className="space-y-3">
      <div>
        <h3 id={headingId} className="text-sm font-semibold text-text">
          {t("settings.sources.cards.title")}
        </h3>
        <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
          <span>
            {tree.isPending
              ? t("settings.sources.loadingSources")
              : t("settings.sources.cards.count", { count: nodes.length, path: mediaDir })}
          </span>
          {nodes.length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => void tree.refetch()}
                disabled={tree.isFetching}
                className={`${TEXT_BUTTON} text-xs disabled:cursor-not-allowed disabled:text-faint`}
              >
                {tree.isFetching ? t("common.loading") : t("settings.sources.cards.refresh")}
              </button>
            </>
          )}
        </p>
      </div>
      {body}
    </section>
  );
}

function FolderCard({
  node,
  mediaDir,
  record,
  undecided,
  scope,
  onToggleScanned,
  onOpen,
}: {
  node: FolderNode;
  mediaDir: string;
  record: FolderSettingsEntry | undefined;
  undecided: boolean;
  scope: ScanScope;
  onToggleScanned: () => void;
  onOpen: () => void;
}) {
  const { t, i18n } = useTranslation();
  const tasks = useFolderSettings().tasks;
  const nameId = useId();
  const noteId = useId();
  const format = (n: number) => n.toLocaleString(i18n.language);
  const tags = record ? ownFolderTags(record, tasks, t, i18n.language) : [];
  const scanned = isScanned(scope, node.path);
  const note = (() => {
    if (scope.mode === "root_only") return t("settings.sources.cards.rootOnly");
    if (scanned && hasDescendant(node.path, scope.excluded)) return t("settings.sources.cards.someSkipped");
    if (!scanned && hasDescendant(node.path, scope.selected)) return t("settings.sources.cards.someScanned");
    return null;
  })();

  return (
    <li
      className={`rounded-md border p-4 ${undecided ? "border-warning-line bg-warning-soft" : "border-border bg-surface-raised"}`}
    >
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0 space-y-1">
          <h4 id={nameId} className="truncate text-sm font-semibold text-text">
            <bdi>{node.name}</bdi>
          </h4>
          <p className="truncate font-mono text-xs text-faint">{`${mediaDir}/${node.path}`}</p>
          <p className="text-xs text-muted">
            {t("library.newFolder.videos", { count: node.counts.videos, n: format(node.counts.videos) })} ·{" "}
            {t("library.newFolder.subtitles", { count: node.counts.subtitles, n: format(node.counts.subtitles) })}
          </p>
          {undecided ? (
            <p className="flex items-center gap-2 pt-1 text-sm text-text">
              <Icon name="folder" className="text-warning" />
              <span>
                <span className="font-semibold">{t("settings.sources.cards.newFolder")}</span>
                {" · "}
                {t("settings.sources.cards.held")}
              </span>
            </p>
          ) : (
            <ul aria-label={t("folderSettings.title")} className="flex flex-wrap gap-2 pt-1">
              {tags.length === 0 ? (
                <li className={`${TAG} border border-border bg-surface text-muted`}>
                  {t("settings.sources.cards.followsGlobal")}
                </li>
              ) : (
                tags.map((tag) => (
                  <li
                    key={tag.label}
                    className={`${TAG} ${tag.emphasis ? "bg-accent-soft text-accent" : "border border-border bg-surface text-text"}`}
                  >
                    {tag.label}
                  </li>
                ))
              )}
            </ul>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-4">
          <label className="inline-flex min-h-touch cursor-pointer items-center gap-2 text-sm text-text has-[:disabled]:cursor-not-allowed has-[:disabled]:text-muted">
            <input
              type="checkbox"
              switch=""
              checked={scanned}
              disabled={scope.mode === "root_only"}
              onChange={onToggleScanned}
              aria-describedby={note ? `${nameId} ${noteId}` : nameId}
              className="shrink-0 accent-accent"
            />
            {t("settings.sources.cards.scanned")}
          </label>
          <button
            type="button"
            onClick={onOpen}
            aria-describedby={nameId}
            className={undecided ? CHOOSE_BUTTON : SECONDARY_BUTTON}
          >
            {undecided ? t("settings.sources.cards.choose") : t("folderSettings.button")}
          </button>
        </div>
      </div>
      {note && (
        <p id={noteId} className="mt-2 text-xs text-muted">
          {note}
        </p>
      )}
    </li>
  );
}

function CardSkeletons() {
  return (
    <ul aria-hidden="true" className="space-y-3">
      {[0, 1, 2].map((key) => (
        <li key={key} className="rounded-md border border-border bg-surface-raised p-4">
          <div className="flex flex-col gap-3 motion-safe:animate-pulse md:flex-row md:justify-between">
            <div className="space-y-2">
              <div className="h-4 w-32 rounded-sm bg-surface-highlight" />
              <div className="h-4 w-48 rounded-sm bg-surface-highlight" />
              <div className="flex gap-2 pt-1">
                <div className="h-6 w-24 rounded-full bg-surface-highlight" />
                <div className="h-6 w-32 rounded-full bg-surface-highlight" />
              </div>
            </div>
            <div className="flex items-center gap-4">
              <div className="h-6 w-24 rounded-full bg-surface-highlight" />
              <div className="h-12 w-32 rounded-sm bg-surface-highlight" />
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}
