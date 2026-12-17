import { useId, useState } from "react";
import { emptyFolderSettings, type AutomationMode } from "../../../shared/folder-settings";
import { heldCount, type HeldFolder } from "../../../shared/scan-hold";
import type { FolderNode } from "../../../shared/scan";
import * as api from "../../api";
import { useFolderTreeQuery, useMutationWithInvalidation, useScanHoldQuery } from "../../hooks";
import { useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import { Icon } from "../../ui/Icon";

type Choice = "new_only" | "follow" | "manual";

const CHOICE =
  "flex min-h-touch flex-col gap-1 rounded-sm border p-4 text-start hover:border-accent-line disabled:cursor-not-allowed disabled:opacity-45";

export function NewFolderNotices({ onOpenSettings }: { onOpenSettings: (folder: string) => void }) {
  const hold = useScanHoldQuery().data;
  const tree = useFolderTreeQuery(true).data;
  const waiting = (hold?.folders ?? []).filter(
    (folder): folder is HeldFolder & { folder: string } =>
      folder.reason === "new_folder" && folder.notice === "shown" && folder.folder !== null,
  );
  if (waiting.length === 0) return null;
  return (
    <div className="mx-4 mt-3 flex shrink-0 flex-col gap-3">
      {waiting.map((folder) => (
        <NewFolderNotice
          key={folder.folder}
          held={folder}
          node={tree?.root.children.find((child) => child.path === folder.folder)}
          onOpenSettings={() => onOpenSettings(folder.folder)}
        />
      ))}
    </div>
  );
}

function NewFolderNotice({
  held,
  node,
  onOpenSettings,
}: {
  held: HeldFolder & { folder: string };
  node: FolderNode | undefined;
  onOpenSettings: () => void;
}) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const [error, setError] = useState<string | null>(null);
  const format = (n: number) => n.toLocaleString(i18n.language);
  const decide = useMutationWithInvalidation(async (choice: Choice | "later") => {
    if (choice === "later") return api.dismissScanHold([held.folder]);
    if (choice === "follow") return api.startHeldScan([held.folder]);
    const automation: AutomationMode = choice;
    return api.saveFolderSettings({ ...emptyFolderSettings(held.folder), automation });
  });
  const choose = async (choice: Choice | "later") => {
    setError(null);
    try {
      await decide.mutateAsync(choice);
    } catch (e) {
      setError(getErrorMessage(e));
    }
  };
  const videos = node?.counts.videos;
  const choices: { value: Choice; title: string; detail: string; recommended?: boolean }[] = [
    {
      value: "new_only",
      title: t("folderSettings.automation.newOnly"),
      detail:
        videos === undefined
          ? t("folderSettings.automation.newOnlyDetailNoCount")
          : t("library.newFolder.newOnlyDetail", { count: videos, n: format(videos) }),
      recommended: true,
    },
    {
      value: "follow",
      title: t("folderSettings.automation.follow"),
      detail: t("library.newFolder.followDetail", { count: heldCount(held), n: format(heldCount(held)) }),
    },
    {
      value: "manual",
      title: t("folderSettings.automation.manual"),
      detail: t("folderSettings.automation.manualDetail"),
    },
  ];

  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-4 rounded-md border border-border bg-surface p-4 shadow-1 sm:p-6"
    >
      <div className="flex items-start gap-3">
        <Icon name="folder" size={20} className="mt-1 shrink-0 text-accent" />
        <div className="min-w-0">
          <h2 id={titleId} className="text-lg font-semibold text-text">
            {t("library.newFolder.title")} <bdi>{held.folder}</bdi>
          </h2>
          <p className="mt-1 text-sm text-muted">
            {node
              ? t("library.newFolder.summary", {
                  videos: t("library.newFolder.videos", { count: node.counts.videos, n: format(node.counts.videos) }),
                  subtitles: t("library.newFolder.subtitles", {
                    count: node.counts.subtitles,
                    n: format(node.counts.subtitles),
                  }),
                })
              : t("library.newFolder.summaryNoCount")}
          </p>
        </div>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        {choices.map((choice) => (
          <button
            key={choice.value}
            type="button"
            disabled={decide.isPending}
            onClick={() => void choose(choice.value)}
            className={`${CHOICE} ${choice.recommended ? "border-accent bg-accent-soft" : "border-border bg-surface"}`}
          >
            <span className="text-sm font-semibold text-text">{choice.title}</span>
            <span className="text-xs leading-5 text-muted">{choice.detail}</span>
            {choice.recommended && (
              <span className="mt-1 text-xs font-medium text-accent">{t("library.newFolder.recommended")}</span>
            )}
          </button>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-4 border-t border-border-subtle pt-3">
        <button
          type="button"
          onClick={onOpenSettings}
          className="inline-flex min-h-touch items-center text-sm text-accent underline-offset-2 hover:underline"
        >
          {t("library.newFolder.moreOptions")}
        </button>
        <button
          type="button"
          disabled={decide.isPending}
          onClick={() => void choose("later")}
          className="ms-auto inline-flex min-h-touch items-center px-3 text-sm text-muted hover:text-text"
        >
          {t("library.newFolder.later")}
        </button>
      </div>
    </section>
  );
}
