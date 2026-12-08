import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../api";
import { useYoutubeFolderMoveQuery } from "../../hooks/queries";
import { useTranslation, type TFunction } from "../../i18n";
import { getErrorMessage } from "../../lib";
import type { YoutubeFolderMoveReport, YoutubePlaylist } from "../../types";
import { ActionButton } from "../../ui/primitives";
import { useConfirm } from "../../ui/ConfirmModal";
import { useToast } from "../../ui/Toast";
import { failureText, refusalText } from "./folder-move-text";
import { Banner } from "./parts";
import { useFolderMoveProgress } from "./useFolderMoveProgress";

interface FolderMoveBannerProps {
  playlist: YoutubePlaylist;
  /** Called with the playlist's new folder once the move finished. */
  onFinished?: (folder: string) => void;
}

type Stopped = NonNullable<YoutubePlaylist["folderMove"]>;

/** True when the move cannot be finished, and every file the records name is on disk where they name it. */
const canForget = (report: YoutubeFolderMoveReport): boolean =>
  !report.canFinish && report.forget.unresolved.length === 0;

/** Where the move's files are on disk, one sentence per state that holds any. */
function whereLines(t: TFunction, stopped: Stopped, report: YoutubeFolderMoveReport): string[] {
  const { files } = report;
  if (!files) return [t("youtube.folderMove.stopped.unreadable")];
  const lines = [
    t("youtube.folderMove.stopped.where", {
      to: stopped.to,
      from: stopped.from,
      moved: files.new,
      total: files.total,
      waiting: files.old,
    }),
  ];
  if (files.missing > 0) lines.push(t("youtube.folderMove.stopped.missing", { count: files.missing }));
  if (files.changed > 0) lines.push(t("youtube.folderMove.stopped.changed", { count: files.changed }));
  const duplicate = files.both + files.blocked;
  if (duplicate > 0) lines.push(t("youtube.folderMove.stopped.duplicate", { count: duplicate }));
  if (report.unproven.length > 0) {
    const folders = report.unproven.map(({ from, to }) => t("youtube.folderMove.stopped.either", { from, to }));
    lines.push(t("youtube.folderMove.stopped.expected", { folders: folders.join(", ") }));
  }
  if (canForget(report)) lines.push(t("youtube.folderMove.stopped.forget.offer"));
  else if (!report.canFinish) lines.push(t("youtube.folderMove.stopped.restore"));
  return lines;
}

/** Why the move cannot be forgotten yet: the folders that lack files the records name. */
const unresolvedLines = (t: TFunction, report: YoutubeFolderMoveReport): string[] =>
  report.forget.unresolved.map(({ folder, files }) =>
    t("youtube.folderMove.stopped.forget.unresolved", { folder, count: files }),
  );

function Detail({ children }: { children: ReactNode }) {
  return <span className="mt-1 block text-xs leading-5 text-muted [overflow-wrap:anywhere]">{children}</span>;
}

type Busy = "finish" | "forget" | null;

/** Finish move and Forget this move, with what each tells the user; settled once either ended the move. */
function useStoppedMoveActions({ playlist, onFinished }: FolderMoveBannerProps) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<Busy>(null);
  const [settled, setSettled] = useState(false);

  const act = async (kind: Exclude<Busy, null>, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    try {
      await work();
    } catch (error) {
      addToast(getErrorMessage(error), "error");
    } finally {
      setBusy(null);
      void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    }
  };

  const finish = () =>
    act("finish", async () => {
      const result = await api.finishYoutubeFolderMove(playlist.id);
      if (result.ok) {
        setSettled(true);
        addToast(t("youtube.folderMove.stopped.finished", { folder: result.playlist.folder }), "success");
        onFinished?.(result.playlist.folder);
      } else if (result.failure) addToast(failureText(t, result.failure), "error");
      else addToast(result.refusal ? refusalText(t, result.refusal) : result.error, "error");
    });

  const forget = async (report: YoutubeFolderMoveReport) => {
    const ok = await confirm({
      title: t("youtube.folderMove.stopped.forget.title"),
      message: t("youtube.folderMove.stopped.forget.message", {
        count: report.forget.resolved,
        folder: playlist.folder,
      }),
      confirmLabel: t("youtube.folderMove.stopped.forget.action"),
      danger: true,
    });
    if (!ok) return;
    await act("forget", async () => {
      const result = await api.forgetYoutubeFolderMove(playlist.id);
      if (result.ok) {
        setSettled(true);
        addToast(t("youtube.folderMove.stopped.forget.done"), "success");
      } else addToast(result.report ? unresolvedLines(t, result.report).join(" ") : result.error, "error");
    });
  };

  return { busy, settled, finish, forget };
}

/**
 * Says that a move of the playlist's folder has not finished and, read from the disk, where its files
 * are. Finish move completes a move the disk can prove; Forget this move ends one it cannot, once every
 * file the records name is where they name it.
 */
export function FolderMoveBanner({ playlist, onFinished }: FolderMoveBannerProps) {
  const { t } = useTranslation();
  const { busy, settled, finish, forget } = useStoppedMoveActions({ playlist, onFinished });
  const stopped = playlist.folderMove;
  const progress = useFolderMoveProgress(playlist.id);
  const running = busy === "finish" ? (progress ?? stopped?.running) : stopped?.running;
  const query = useYoutubeFolderMoveQuery(playlist.id, Boolean(stopped) && !running && !settled);
  if (!stopped || settled) return null;
  const report = query.data;
  const forgettable = report && canForget(report);
  const stuck = report && !report.canFinish && !forgettable;
  const action = running ? undefined : (
    <div className="flex w-full shrink-0 flex-wrap justify-end gap-2 self-center sm:w-auto">
      {((report && !report.canFinish) || query.isError) && (
        <ActionButton variant="ghost" size="sm" onClick={() => void query.refetch()} busy={query.isFetching}>
          {t("youtube.folderMove.stopped.checkAgain")}
        </ActionButton>
      )}
      {report?.canFinish && (
        <ActionButton variant="danger" size="sm" onClick={() => void finish()} busy={busy === "finish"}>
          {busy === "finish" ? t("youtube.folderMove.stopped.finishing") : t("youtube.folderMove.stopped.finish")}
        </ActionButton>
      )}
      {forgettable && (
        <ActionButton variant="danger" size="sm" onClick={() => void forget(report)} busy={busy === "forget"}>
          {t("youtube.folderMove.stopped.forget.action")}
        </ActionButton>
      )}
    </div>
  );

  return (
    <Banner tone="bad" title={t("youtube.folderMove.stopped.title")} action={action}>
      {running && t("youtube.folderMove.progress", { done: running.done, total: running.total })}
      {!running && !report && !query.isError && t("youtube.folderMove.stopped.checking")}
      {!running && query.isError && getErrorMessage(query.error)}
      {!running && report && [...whereLines(t, stopped, report), t("youtube.folderMove.stopped.held")].join(" ")}
      {!running && stuck && <Detail>{unresolvedLines(t, report).join(" ")}</Detail>}
      {stopped.error && <Detail>{t("youtube.folderMove.stopped.detail", { error: stopped.error })}</Detail>}
    </Banner>
  );
}
