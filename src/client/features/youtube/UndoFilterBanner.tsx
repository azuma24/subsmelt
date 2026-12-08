import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation, type TFunction } from "../../i18n";
import * as api from "../../api";
import { useToast } from "../../ui/Toast";
import { getErrorMessage } from "../../lib";
import type { YoutubeBackfill, YoutubePlaylist } from "../../types";
import { ActionButton } from "../../ui/primitives";
import { Banner } from "./parts";
import { monthLabel } from "./format";

function choiceLabel(backfill: YoutubeBackfill, t: TFunction, lang: string): string {
  switch (backfill.kind) {
    case "all":
      return t("youtube.dialog.all");
    case "none":
      return t("youtube.dialog.none");
    case "posted_since":
      return t("youtube.undo.postedSince", { month: monthLabel(backfill.date, lang) });
  }
}

/**
 * Puts back the filter a change replaced, while videos that change released
 * still wait to download, or dismisses the offer. Either way the banner goes,
 * so `onClosed` takes keyboard focus somewhere that stays.
 */
export function UndoFilterBanner({ playlist, onClosed }: { playlist: YoutubePlaylist; onClosed: () => void }) {
  const { t, i18n } = useTranslation();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<"undo" | "dismiss" | null>(null);
  const { undo } = playlist;
  if (!undo) return null;

  const run = async (kind: "undo" | "dismiss") => {
    if (busy) return;
    setBusy(kind);
    try {
      if (kind === "undo") {
        const { skipped } = await api.undoYoutubeBackfill(playlist.id);
        addToast(t("youtube.undo.done", { count: skipped }), "success");
      } else {
        await api.dismissYoutubeBackfillUndo(playlist.id);
      }
      onClosed();
    } catch (error) {
      const key = kind === "undo" ? "youtube.undo.failed" : "youtube.undo.dismissFailed";
      addToast(t(key, { error: getErrorMessage(error) }), "error");
    } finally {
      setBusy(null);
      void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    }
  };

  // A manual playlist releases videos to the user's list, not the download queue.
  const titleKey = playlist.mode === "auto" ? "youtube.undo.title" : "youtube.undo.waiting";
  return (
    <Banner
      tone="warn"
      role="status"
      title={t(titleKey, { count: undo.queued, choice: choiceLabel(playlist.backfill, t, i18n.language) })}
      action={
        <div className="flex w-full shrink-0 justify-end gap-2 self-center sm:w-auto">
          <ActionButton variant="warning" size="sm" onClick={() => void run("undo")} busy={busy === "undo"}>
            {busy === "undo" ? t("youtube.undo.undoing") : t("youtube.undo.action")}
          </ActionButton>
          <ActionButton variant="quiet" size="sm" onClick={() => void run("dismiss")} busy={busy === "dismiss"}>
            {t("youtube.undo.dismiss")}
          </ActionButton>
        </div>
      }
    >
      {t("youtube.undo.downloading")}
    </Banner>
  );
}
