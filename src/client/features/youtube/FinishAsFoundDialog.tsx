import { useTranslation } from "../../i18n";
import type { YoutubeFinishAsFoundPlan } from "../../types";
import { ModalShell } from "../../ui/ModalShell";
import { ActionButton } from "../../ui/primitives";
import { NamedFileList } from "./parts";

interface FinishAsFoundDialogProps {
  plan: YoutubeFinishAsFoundPlan;
  /** The folder the playlist uses once the move ends. */
  to: string;
  /** The disk changed since the list the person last saw, so this one replaces it. */
  changed: boolean;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const SECTIONS = ["move", "changed", "missing"] as const;

/** Asks before Finish with what is there, listing what it will do to each file of the move. */
export function FinishAsFoundDialog({ plan, to, changed, busy, onConfirm, onCancel }: FinishAsFoundDialogProps) {
  const { t } = useTranslation();
  const label = t("youtube.status.filesMissing");
  return (
    <ModalShell
      title={t("youtube.folderMove.stopped.asFound.title")}
      onClose={busy ? () => undefined : onCancel}
      overlayClassName="fixed inset-0 z-[90] flex items-end justify-center bg-scrim p-0 md:items-center md:p-4"
      panelClassName="flex max-h-[90dvh] w-full max-w-lg flex-col gap-4 rounded-t-md border border-border bg-surface p-6 md:rounded-md"
    >
      {changed && (
        <p
          role="alert"
          className="rounded-sm border border-warning-line bg-warning-soft px-3 py-2 text-sm leading-6 text-warning"
        >
          {t("youtube.folderMove.stopped.asFound.changedNotice")}
        </p>
      )}
      <div className="min-h-0 space-y-4 overflow-y-auto">
        <p className="text-sm leading-6 text-muted">{t("youtube.folderMove.stopped.asFound.intro", { to })}</p>
        {SECTIONS.filter((section) => plan[section].count > 0).map((section) => (
          <NamedFileList
            key={section}
            files={plan[section]}
            label={t(`youtube.folderMove.stopped.asFound.${section}`, { count: plan[section].count, to, label })}
          />
        ))}
      </div>
      <div className="flex flex-wrap justify-end gap-3">
        <ActionButton variant="quiet" onClick={onCancel} disabled={busy}>
          {t("common.cancel")}
        </ActionButton>
        <ActionButton variant="danger" onClick={onConfirm} busy={busy}>
          {t("youtube.folderMove.stopped.asFound.action")}
        </ActionButton>
      </div>
    </ModalShell>
  );
}
