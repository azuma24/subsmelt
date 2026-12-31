import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import * as api from "../../../api";
import { useTranslation } from "../../../i18n";
import { getErrorMessage } from "../../../lib";
import { ActionButton, ProgressSmall } from "../../../ui/primitives";

interface Props {
  model: string;
  /** Tells one server's downloads from another's. */
  server: string;
  /** The download stopped, so what the server has may have changed. */
  onSettled: () => void;
}

/** Downloads a model on the Lemonade server, which keeps going when this page closes. */
export function LemonadeDownload({ model, server, onSettled }: Props) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const queryKey = ["lemonade-download", server, model];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.lemonadeDownload(model, { signal }),
    gcTime: 0,
    retry: false,
    refetchInterval: ({ state }) => (isActive(state.data?.download?.status) ? 1_000 : false),
  });
  const change = useMutation({
    mutationFn: (method: "POST" | "DELETE") => api.lemonadeDownload(model, { method }),
    onSuccess: (data) => queryClient.setQueryData(queryKey, data),
  });

  const download = query.data?.download;
  const status = download?.status;
  const active = isActive(status);
  const wasActive = useRef(false);
  useEffect(() => {
    // Lemonade forgets a finished download after 30 seconds, so one that
    // disappeared has settled too.
    if (status === "completed" || (wasActive.current && !active)) onSettled();
    wasActive.current = active;
  }, [status, active, onSettled]);

  const gb = new Intl.NumberFormat(i18n.language, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const size = (bytes: number) => gb.format(bytes / 1e9);
  const error = change.error ?? query.error;
  const message = error
    ? t("settings.models.downloadFailed", { model, message: getErrorMessage(error) })
    : status === "failed"
      ? t("settings.transcription.lemonadeDownloadFailed")
      : status === "cancelling"
        ? t("settings.models.downloadCancelling")
        : status === "downloading"
          ? t("settings.models.downloading")
          : status === "cancelled"
            ? t("settings.models.downloadCancelled")
            : "";

  return (
    <div className="space-y-2">
      {download && active && (
        <>
          <ProgressSmall pct={download.totalBytes ? (download.downloadedBytes / download.totalBytes) * 100 : 0} large />
          {download.totalBytes > 0 && (
            <p className="text-xs text-muted">
              {size(download.downloadedBytes)} / {size(download.totalBytes)} GB
            </p>
          )}
        </>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {active ? (
          <ActionButton
            variant="ghost"
            size="sm"
            busy={change.isPending}
            disabled={status === "cancelling"}
            onClick={() => change.mutate("DELETE")}
          >
            {t("common.cancel")}
          </ActionButton>
        ) : (
          <ActionButton
            variant="ghost"
            size="sm"
            busy={change.isPending}
            disabled={query.isPending || status === "completed"}
            onClick={() => change.mutate("POST")}
          >
            {t("settings.models.download")}
          </ActionButton>
        )}
        <span
          role="status"
          className={`text-xs wrap-anywhere ${error || status === "failed" ? "text-danger" : "text-muted"}`}
        >
          {message}
        </span>
      </div>
    </div>
  );
}

function isActive(status: string | undefined) {
  return status === "downloading" || status === "cancelling";
}
