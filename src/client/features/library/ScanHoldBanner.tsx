import { useQueryClient } from "@tanstack/react-query";
import { heldCount, type HeldFolder } from "../../../shared/scan-hold";
import * as api from "../../api";
import { LIBRARY_QUERY_KEY, SCAN_HOLD_QUERY_KEY, useMutationWithInvalidation, useScanHoldQuery } from "../../hooks";
import { type TFunction, useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import { Icon } from "../../ui/Icon";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";

function folderWork(folder: HeldFolder, t: TFunction, format: (n: number) => string): string {
  const parts = [
    folder.translations > 0 &&
      t("library.scanHold.translations", { count: folder.translations, n: format(folder.translations) }),
    folder.transcriptions > 0 &&
      t("library.scanHold.transcriptions", { count: folder.transcriptions, n: format(folder.transcriptions) }),
  ].filter((part): part is string => Boolean(part));
  return parts.length === 2 ? t("library.scanHold.both", { first: parts[0], second: parts[1] }) : parts[0];
}

export function ScanHoldBanner() {
  const { t, i18n } = useTranslation();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const hold = useScanHoldQuery().data;
  const startMutation = useMutationWithInvalidation((folders?: (string | null)[]) => api.startHeldScan(folders));
  const dismissMutation = useMutationWithInvalidation((folders: (string | null)[]) => api.dismissScanHold(folders));
  const shown = (hold?.folders ?? []).filter((folder) => folder.reason === "over_limit" && folder.notice === "shown");
  if (!hold || shown.length === 0) return null;

  const format = (n: number) => n.toLocaleString(i18n.language);
  const total = shown.reduce((sum, folder) => sum + heldCount(folder), 0);
  const busy = startMutation.isPending || dismissMutation.isPending;
  const folderName = (folder: HeldFolder) => folder.folder ?? t("library.folder.root");

  const start = async (folders?: (string | null)[]) => {
    try {
      const result = await startMutation.mutateAsync(folders);
      queryClient.setQueryData(LIBRARY_QUERY_KEY, result);
      addToast(t("dashboard.toast.scanComplete", { total: result.totalSubtitles, newJobs: result.newJobs }), "info");
    } catch (e) {
      addToast(t("dashboard.toast.scanFailed", { message: getErrorMessage(e) }), "error");
    }
  };
  const dismiss = async () => {
    try {
      queryClient.setQueryData(
        SCAN_HOLD_QUERY_KEY,
        await dismissMutation.mutateAsync(shown.map((folder) => folder.folder)),
      );
    } catch (e) {
      addToast(getErrorMessage(e), "error");
    }
  };

  return (
    <div
      role="status"
      className="mx-4 mt-3 flex shrink-0 flex-col gap-3 rounded-sm border border-warning-line bg-warning-soft px-4 py-3"
    >
      <div className="flex items-start gap-4">
        <Icon name="warning" size={20} className="mt-1 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-text">
            {t("library.scanHold.title", { total: format(total), limit: format(hold.limit), count: shown.length })}
          </p>
          <p className="mt-1 text-sm text-muted">{t("library.scanHold.detail")}</p>
        </div>
      </div>
      <ul className="flex flex-col gap-2 sm:ps-9">
        {shown.map((folder) => (
          <li key={folder.folder ?? ""} className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="min-w-0 flex-1 basis-48 text-sm">
              <bdi className="font-medium text-text">{folderName(folder)}</bdi>
              <span className="text-muted"> · {folderWork(folder, t, format)}</span>
            </span>
            <ActionButton variant="attention" size="sm" busy={busy} onClick={() => void start([folder.folder])}>
              {t("library.scanHold.start", { n: format(heldCount(folder)) })}
            </ActionButton>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {shown.length > 1 && (
          <ActionButton
            variant="ghost"
            size="sm"
            busy={busy}
            onClick={() => void start(shown.map((folder) => folder.folder))}
          >
            {t("library.scanHold.startAll", { n: format(total) })}
          </ActionButton>
        )}
        <ActionButton variant="quiet" size="sm" onClick={() => void dismiss()} disabled={busy}>
          {t("library.scanHold.dismiss")}
        </ActionButton>
      </div>
    </div>
  );
}
