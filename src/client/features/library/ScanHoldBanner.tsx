import { useQueryClient } from "@tanstack/react-query";
import { heldTotal, type HeldFolder, type HeldScan } from "../../../shared/scan-hold";
import * as api from "../../api";
import { LIBRARY_QUERY_KEY, SCAN_HOLD_QUERY_KEY, useMutationWithInvalidation, useScanHoldQuery } from "../../hooks";
import { type TFunction, useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import { Icon } from "../../ui/Icon";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";

const LISTED_FOLDERS = 3;

function folderWork(folder: HeldFolder, t: TFunction, format: (n: number) => string): string {
  const parts = [
    folder.translations > 0 &&
      t("library.scanHold.translations", { count: folder.translations, n: format(folder.translations) }),
    folder.transcriptions > 0 &&
      t("library.scanHold.transcriptions", { count: folder.transcriptions, n: format(folder.transcriptions) }),
  ].filter((part): part is string => Boolean(part));
  const work = parts.length === 2 ? t("library.scanHold.both", { first: parts[0], second: parts[1] }) : parts[0];
  return t("library.scanHold.folder", { folder: folder.folder ?? t("library.folder.root"), work });
}

function heldBreakdown(scan: HeldScan, t: TFunction, format: (n: number) => string): string[] {
  const listed = scan.folders.slice(0, LISTED_FOLDERS).map((folder) => folderWork(folder, t, format));
  const rest = scan.folders.length - listed.length;
  return rest > 0 ? [...listed, t("library.scanHold.moreFolders", { count: rest, n: format(rest) })] : listed;
}

export function ScanHoldBanner() {
  const { t, i18n } = useTranslation();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const hold = useScanHoldQuery().data;
  const startMutation = useMutationWithInvalidation(() => api.startHeldScan());
  const dismissMutation = useMutationWithInvalidation(() => api.dismissScanHold());
  if (hold?.status !== "held") return null;

  const format = (n: number) => n.toLocaleString(i18n.language);
  const total = heldTotal(hold.scan);
  const busy = startMutation.isPending || dismissMutation.isPending;

  const start = async () => {
    try {
      const result = await startMutation.mutateAsync();
      queryClient.setQueryData(LIBRARY_QUERY_KEY, result);
      addToast(t("dashboard.toast.scanComplete", { total: result.totalSubtitles, newJobs: result.newJobs }), "info");
    } catch (e) {
      addToast(t("dashboard.toast.scanFailed", { message: getErrorMessage(e) }), "error");
    }
  };
  const dismiss = async () => {
    try {
      queryClient.setQueryData(SCAN_HOLD_QUERY_KEY, await dismissMutation.mutateAsync());
    } catch (e) {
      addToast(getErrorMessage(e), "error");
    }
  };

  return (
    <div
      role="status"
      className="mx-4 mt-3 flex shrink-0 flex-wrap items-center gap-x-4 gap-y-3 rounded-sm border border-warning-line bg-warning-soft px-4 py-3"
    >
      <Icon name="warning" size={20} className="shrink-0 self-start text-warning sm:self-center" />
      <div className="min-w-0 flex-1 basis-64">
        <p className="text-sm font-semibold text-text">
          {t("library.scanHold.title", { total: format(total), limit: format(hold.scan.limit) })}
        </p>
        <p className="mt-1 text-sm text-muted">
          {t("library.scanHold.detail", { breakdown: heldBreakdown(hold.scan, t, format).join(" · ") })}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <ActionButton variant="attention" size="sm" onClick={() => void start()} busy={busy}>
          {startMutation.isPending ? t("library.scanning") : t("library.scanHold.start", { n: format(total) })}
        </ActionButton>
        <ActionButton variant="quiet" size="sm" onClick={() => void dismiss()} disabled={busy}>
          {t("library.scanHold.dismiss")}
        </ActionButton>
      </div>
    </div>
  );
}
