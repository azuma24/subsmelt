import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../api";
import { useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib/errors";
import type { YoutubeChannelSummary } from "../../types";
import { RowActionsMenu } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { ChannelFolderDialog } from "./ChannelFolderDialog";

interface ChannelHeaderProps {
  channel: YoutubeChannelSummary;
  /** How many of the channel's playlists the list shows now. */
  shown: number;
  /** The YouTube download folder, relative to the media root. */
  downloadDir: string;
}

/** The heading of a channel's playlists, with the two things set for the whole channel: sharing and its folder. */
export function ChannelHeader({ channel, shown, downloadDir }: ChannelHeaderProps) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const switchId = useId();
  const box = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const mixed = channel.sharing === "mixed";
  const total = channel.playlistIds.length;

  // A checkbox shows "some" only through this property; there is no attribute for it.
  useEffect(() => {
    if (box.current) box.current.indeterminate = mixed;
  }, [mixed]);

  const share = async (shared: boolean) => {
    setSaving(true);
    try {
      await api.setYoutubeChannelSharing(channel.key, shared);
      addToast(
        t(shared ? "youtube.channel.sharedToast" : "youtube.channel.unsharedToast", {
          count: total,
          channel: channel.name,
        }),
        "success",
      );
    } catch (error) {
      addToast(getErrorMessage(error), "error");
    } finally {
      setSaving(false);
      void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    }
  };

  return (
    <div className="flex flex-col gap-2 border-b border-border pb-2 md:flex-row md:items-center md:justify-between">
      <div className="min-w-0">
        <h2 className="break-words text-xl font-semibold leading-7 text-text">{channel.name}</h2>
        <p className="break-words text-xs leading-5 text-faint">
          {[
            shown === total
              ? t("youtube.channel.playlists", { count: total })
              : t("youtube.channel.playlistsShown", { shown, count: total }),
            `${downloadDir}/${channel.folder}`,
          ].join(" · ")}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <label
          htmlFor={switchId}
          className="flex min-h-touch cursor-pointer items-center gap-3 rounded-sm border border-border bg-surface-raised px-3 text-sm text-text has-[:checked]:border-accent has-[:checked]:bg-accent-soft has-[:indeterminate]:border-accent"
        >
          <input
            ref={box}
            id={switchId}
            type="checkbox"
            checked={channel.sharing === "all"}
            disabled={saving}
            onChange={(event) => void share(event.target.checked)}
            aria-describedby={`${switchId}-state`}
            className="accent-accent"
          />
          <span className="flex flex-col leading-5">
            {t("youtube.knowledgeBase.switch")}
            <small id={`${switchId}-state`} className="text-xs text-muted">
              {t(`youtube.channel.sharing.${channel.sharing}`)}
            </small>
          </span>
        </label>
        <RowActionsMenu items={[{ label: t("youtube.channel.renameFolder"), onClick: () => setRenaming(true) }]} />
      </div>
      {renaming && (
        <ChannelFolderDialog channel={channel} downloadDir={downloadDir} onClose={() => setRenaming(false)} />
      )}
    </div>
  );
}
