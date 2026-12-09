import { useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../api";
import { useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib/errors";
import type { YoutubeChannelSummary } from "../../types";
import { FORM_CONTROL_CLS, FORM_LABEL_CLS } from "../../ui/form-classes";
import { Icon } from "../../ui/Icon";
import { ModalShell } from "../../ui/ModalShell";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";

interface ChannelFolderDialogProps {
  channel: YoutubeChannelSummary;
  downloadDir: string;
  onClose: () => void;
}

/** Gives a channel's folder another name. Each of its playlists is then moved there, one after the other. */
export function ChannelFolderDialog({ channel, downloadDir, onClose }: ChannelFolderDialogProps) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const inputId = useId();
  const [folder, setFolder] = useState(channel.folder);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unchanged = folder.trim() === channel.folder || folder.trim() === "";

  const save = async () => {
    if (unchanged || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.renameYoutubeChannelFolder(channel.key, folder.trim());
      addToast(t("youtube.channel.folderDialog.started", { channel: channel.name, folder: folder.trim() }), "success");
      void queryClient.invalidateQueries({ queryKey: ["youtube"] });
      onClose();
    } catch (failure) {
      setError(getErrorMessage(failure));
      setSaving(false);
    }
  };

  return (
    <ModalShell
      title={t("youtube.channel.folderDialog.title", { channel: channel.name })}
      onClose={saving ? () => undefined : onClose}
      overlayClassName="fixed inset-0 z-[90] flex items-end justify-center bg-scrim p-0 md:items-center md:p-4"
      panelClassName="flex max-h-[90dvh] w-full max-w-lg flex-col gap-4 rounded-t-md border border-border bg-surface p-6 md:rounded-md"
    >
      {/* Enter in the one field submits the form; the button below does the same. */}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        className="space-y-4"
      >
        <div>
          <label htmlFor={inputId} className={FORM_LABEL_CLS}>
            {t("youtube.channel.folderDialog.label")}
          </label>
          <div className="flex items-center gap-2">
            <span className="min-w-0 max-w-[45%] shrink truncate font-mono text-xs text-faint" title={downloadDir}>
              {downloadDir}
            </span>
            <span className="-ml-1 font-mono text-xs text-faint">/</span>
            <input
              id={inputId}
              value={folder}
              onChange={(event) => setFolder(event.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${inputId}-hint ${inputId}-error` : `${inputId}-hint`}
              className={`${FORM_CONTROL_CLS} min-h-touch min-w-0 flex-1`}
            />
          </div>
          <p id={`${inputId}-hint`} className="mt-1 text-xs leading-5 text-faint">
            {t("youtube.channel.folderDialog.hint", { count: channel.playlistIds.length })}
          </p>
          {error && (
            <p
              id={`${inputId}-error`}
              role="alert"
              className="mt-1 flex items-start gap-1 text-xs leading-5 text-danger"
            >
              <Icon name="error" />
              {error}
            </p>
          )}
        </div>
        <div className="flex flex-wrap justify-end gap-3">
          <ActionButton variant="quiet" onClick={onClose} disabled={saving}>
            {t("common.cancel")}
          </ActionButton>
          <ActionButton onClick={() => void save()} busy={saving} disabled={unchanged}>
            {t("youtube.channel.folderDialog.action")}
          </ActionButton>
        </div>
      </form>
    </ModalShell>
  );
}
