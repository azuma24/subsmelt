import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../api";
import { useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import type { YoutubePlaylist } from "../../types";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { failureText, refusalText } from "./folder-move-text";
import { Banner } from "./parts";

interface FolderMoveBannerProps {
  playlist: YoutubePlaylist;
  /** Called with the playlist's new folder once the move finished. */
  onFinished?: (folder: string) => void;
}

/**
 * Says that a move of the playlist's folder stopped, where its files are now, and that its downloads
 * wait; Finish move runs the recovery a restart would.
 */
export function FolderMoveBanner({ playlist, onFinished }: FolderMoveBannerProps) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const [finishing, setFinishing] = useState(false);
  const [finished, setFinished] = useState(false);
  const stopped = playlist.folderMove;
  if (!stopped || finished) return null;

  const finish = async () => {
    if (finishing) return;
    setFinishing(true);
    try {
      const result = await api.finishYoutubeFolderMove(playlist.id);
      if (result.ok) {
        setFinished(true);
        addToast(t("youtube.folderMove.stopped.finished", { folder: result.playlist.folder }), "success");
        onFinished?.(result.playlist.folder);
      } else if (result.failure) addToast(failureText(t, result.failure), "error");
      else addToast(result.refusal ? refusalText(t, result.refusal) : result.error, "error");
    } catch (error) {
      addToast(getErrorMessage(error), "error");
    } finally {
      setFinishing(false);
      void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    }
  };

  const where = (["media", "notes"] as const).flatMap((tree) => {
    const files = stopped[tree];
    return files ? [t(`youtube.folderMove.stopped.${tree}.${files.files}`, { from: files.from, to: files.to })] : [];
  });
  return (
    <Banner
      tone="bad"
      title={t("youtube.folderMove.stopped.title")}
      action={
        stopped.readable ? (
          <div className="flex w-full shrink-0 justify-end self-center sm:w-auto">
            <ActionButton variant="danger" size="sm" onClick={() => void finish()} busy={finishing}>
              {finishing ? t("youtube.folderMove.stopped.finishing") : t("youtube.folderMove.stopped.finish")}
            </ActionButton>
          </div>
        ) : undefined
      }
    >
      {stopped.readable
        ? [...where, t("youtube.folderMove.stopped.held")].join(" ")
        : t("youtube.folderMove.stopped.unreadable")}
      {stopped.error && (
        <span className="mt-1 block text-xs leading-5 text-muted [overflow-wrap:anywhere]">
          {t("youtube.folderMove.stopped.detail", { error: stopped.error })}
        </span>
      )}
    </Banner>
  );
}
